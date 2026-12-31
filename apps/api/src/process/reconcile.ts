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
import { listOpenProcessRuns, updateProcessRun } from "./runs-repository.js";
import { supervisor } from "./supervisor.js";

function nowIso() {
  return new Date().toISOString();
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
      try {
        const tree = LinuxShutdownTree.restore(run.shutdownTree, pid);
        if (tree?.remaining()) {
          if (instance) {
            supervisor.adopt(instance, run, pid, tree);
            summary.adopted += 1;
          } else summary.deferred += 1;
          continue;
        }
      } catch (error) {
        logger.warn(
          { err: error, runId: run.id },
          "Could not verify stopping process tree",
        );
        summary.deferred += 1;
        continue;
      }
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
