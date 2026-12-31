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

const DEFERRED_SHUTDOWN_INTERVAL_MS = 1_000;

type InterruptedShutdown = {
  run: ProcessRun;
  pid: number;
  tree: LinuxShutdownTree;
};

const deferredShutdowns = new Map<string, InterruptedShutdown>();

function closeExitedRun(run: ProcessRun) {
  updateProcessRun(run.id, {
    pid: null,
    shutdownTree: null,
    status: "exited",
    stoppedAt: nowIso(),
    exitCode: null,
    stopReason: run.stopReason ?? "crash",
  });
}

function settleShutdown(
  shutdown: InterruptedShutdown,
  instance: Instance | null | undefined,
): "adopted" | "deferred" | "exited" {
  const { run, pid, tree } = shutdown;
  if (!tree.remaining()) {
    closeExitedRun(run);
    deferredShutdowns.delete(run.id);
    return "exited";
  }
  if (!instance) {
    deferredShutdowns.set(run.id, shutdown);
    return "deferred";
  }
  supervisor.adopt(instance, run, pid, tree);
  deferredShutdowns.delete(run.id);
  return "adopted";
}

export function settleDeferredShutdowns(
  findInstance: (name: string) => Instance | null,
) {
  for (const shutdown of deferredShutdowns.values()) {
    const outcome = settleShutdown(
      shutdown,
      findInstance(shutdown.run.instanceId),
    );
    if (outcome === "exited") cleanupOrphanNumaCgroups();
  }
}

export function startDeferredShutdownLoop(options: {
  findInstance: (name: string) => Instance | null;
  onError: (error: unknown) => void;
}): () => void {
  return startAsyncIntervalLoop(
    async () => settleDeferredShutdowns(options.findInstance),
    {
      intervalMs: DEFERRED_SHUTDOWN_INTERVAL_MS,
      onError: options.onError,
    },
  );
}

function recoverShutdown(
  run: ProcessRun,
  pid: number,
  shutdownTree: string,
  instance: Instance | undefined,
): "adopted" | "deferred" | "exited" {
  try {
    const tree = LinuxShutdownTree.restore(shutdownTree, pid);
    if (tree) return settleShutdown({ run, pid, tree }, instance);
    closeExitedRun(run);
    return "exited";
  } catch (error) {
    logger.warn(
      { err: error, runId: run.id },
      "Could not verify stopping process tree",
    );
    return "deferred";
  }
}

export function reconcileProcessRuns(
  instances: Instance[],
  quarantinedInstanceNames?: Set<string>,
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
    const pid = parsePidText(run.pid);
    const instance = instances.find((entry) => entry.name === run.instanceId);
    if (pid && run.shutdownTree) {
      summary[recoverShutdown(run, pid, run.shutdownTree, instance)] += 1;
      continue;
    }
    if (!pid || !isPidAlive(pid)) {
      closeExitedRun(run);
      summary.exited += 1;
      continue;
    }

    const snapshot = parseLaunchSnapshot(run.launchSnapshot);
    if (
      quarantinedInstanceNames?.has(run.instanceId) &&
      snapshot?.binaryPath &&
      processCommandMatchesBinary(pid, snapshot.binaryPath)
    ) {
      summary.deferred += 1;
      continue;
    }
    const expectedBinary = snapshot?.binaryPath ?? instance?.binaryPath ?? null;
    if (
      instance &&
      expectedBinary &&
      processCommandMatchesBinary(pid, expectedBinary)
    ) {
      supervisor.adopt(instance, run, pid);
      summary.adopted += 1;
      continue;
    }

    updateProcessRun(run.id, {
      pid,
      status: "stale",
    });
    summary.stale += 1;
  }

  cleanupOrphanNumaCgroups();

  return summary;
}
