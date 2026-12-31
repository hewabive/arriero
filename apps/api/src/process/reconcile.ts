import type { Instance } from "@arriero/core";

import { cleanupOrphanNumaCgroups } from "../numa/index.js";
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

function resumeShutdown(
  run: ProcessRun,
  pid: number,
  shutdownTree: string,
  instance: Instance | undefined,
): "adopted" | "deferred" | null {
  try {
    const tree = LinuxShutdownTree.restore(shutdownTree, pid);
    if (!tree?.remaining()) return null;
    if (!instance) return "deferred";
    supervisor.adopt(instance, run, pid, tree);
    return "adopted";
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
    const resumed =
      pid && run.shutdownTree
        ? resumeShutdown(run, pid, run.shutdownTree, instance)
        : null;
    if (resumed) {
      summary[resumed] += 1;
      continue;
    }
    if (run.shutdownTree || !pid || !isPidAlive(pid)) {
      updateProcessRun(run.id, {
        pid: null,
        shutdownTree: null,
        status: "exited",
        stoppedAt: nowIso(),
        exitCode: null,
        stopReason: run.stopReason ?? "crash",
      });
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
