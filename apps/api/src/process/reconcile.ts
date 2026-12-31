import type { Instance } from "@arriero/core";

import { cleanupOrphanNumaCgroups } from "../numa/index.js";
import { startAsyncIntervalLoop } from "../utils/interval-loop.js";
import { parseLaunchSnapshot } from "./launch-snapshot.js";
import { LinuxShutdownTree } from "./linux-shutdown-tree.js";
import { logger } from "../logger.js";
import {
  isPidAlive,
  parsePidText,
  processCommandMatchesBinary,
} from "./pid.js";
import {
  listOpenProcessRuns,
  type ProcessRun,
  updateProcessRun,
} from "./runs-repository.js";
import { supervisor } from "./supervisor.js";

function nowIso() {
  return new Date().toISOString();
}

const DEFERRED_RUN_INTERVAL_MS = 1_000;

type OpenRun = {
  run: ProcessRun;
  pid: number | null;
  tree: LinuxShutdownTree | null;
};

type RunOutcome = "adopted" | "stale" | "exited" | "deferred";

const deferredRuns = new Map<string, OpenRun>();

function recoverOpenRun(run: ProcessRun): OpenRun {
  const pid = parsePidText(run.pid);
  if (!pid || !run.shutdownTree) return { run, pid, tree: null };
  const tree = LinuxShutdownTree.restore(run.shutdownTree, pid);
  return { run, pid: tree && pid, tree };
}

function settleRun(
  { run, pid, tree }: OpenRun,
  instances: Instance[],
  quarantinedInstanceNames: Set<string>,
): RunOutcome {
  if (!pid || !(tree ? tree.remaining() : isPidAlive(pid))) {
    updateProcessRun(run.id, {
      pid: null,
      shutdownTree: null,
      status: "exited",
      stoppedAt: nowIso(),
      exitCode: null,
      stopReason: run.stopReason ?? "crash",
    });
    return "exited";
  }

  const instance = instances.find((entry) => entry.name === run.instanceId);
  if (tree) {
    if (!instance) return "deferred";
    supervisor.adopt(instance, run, pid, tree);
    return "adopted";
  }

  const binaryPath =
    parseLaunchSnapshot(run.launchSnapshot)?.binaryPath ?? instance?.binaryPath;
  if (binaryPath && processCommandMatchesBinary(pid, binaryPath)) {
    if (quarantinedInstanceNames.has(run.instanceId)) return "deferred";
    if (instance) {
      supervisor.adopt(instance, run, pid);
      return "adopted";
    }
  }

  updateProcessRun(run.id, { pid, status: "stale" });
  return "stale";
}

export function reconcileProcessRuns(
  instances: Instance[],
  quarantinedInstanceNames = new Set<string>(),
) {
  const runs = listOpenProcessRuns();
  const summary = {
    checked: runs.length,
    adopted: 0,
    stale: 0,
    exited: 0,
    deferred: 0,
  };

  for (const run of runs) {
    try {
      const open = recoverOpenRun(run);
      const outcome = settleRun(open, instances, quarantinedInstanceNames);
      if (outcome === "deferred") deferredRuns.set(run.id, open);
      summary[outcome] += 1;
    } catch (error) {
      if (!run.shutdownTree) throw error;
      logger.warn(
        { err: error, runId: run.id },
        "Could not verify stopping process tree",
      );
      summary.deferred += 1;
    }
  }

  cleanupOrphanNumaCgroups();

  return summary;
}

export function settleDeferredRuns(
  instances: Instance[],
  quarantinedInstanceNames = new Set<string>(),
) {
  for (const [id, open] of deferredRuns) {
    const outcome = settleRun(open, instances, quarantinedInstanceNames);
    if (outcome === "deferred") continue;
    deferredRuns.delete(id);
    cleanupOrphanNumaCgroups();
  }
}

export function startDeferredRunLoop(options: {
  listInstances: () => Instance[];
  listQuarantinedInstanceNames: () => string[];
  onError: (error: unknown) => void;
}): () => void {
  return startAsyncIntervalLoop(
    async () => {
      if (deferredRuns.size === 0) return;
      settleDeferredRuns(
        options.listInstances(),
        new Set(options.listQuarantinedInstanceNames()),
      );
    },
    { intervalMs: DEFERRED_RUN_INTERVAL_MS, onError: options.onError },
  );
}
