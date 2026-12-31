import type { Instance } from "@arriero/core";

import { cleanupOrphanNumaCgroups } from "../numa/index.js";
import { parseLaunchSnapshot } from "./launch-snapshot.js";
import { RunReconciler } from "./run-reconciler.js";
import {
  listOpenProcessRuns,
  type ProcessRun,
  type ProcessStopReason,
  updateProcessRun,
} from "./runs-repository.js";
import { supervisor } from "./supervisor.js";

export const processRunReconciler = new RunReconciler<
  ProcessStopReason,
  ProcessRun,
  Instance
>({
  listOpenRuns: listOpenProcessRuns,
  definitionName: (run) => run.instanceId,
  launchedBinary: (run, instance) =>
    parseLaunchSnapshot(run.launchSnapshot)?.binaryPath ?? instance?.binaryPath,
  adopt: (instance, run, pid, tree) =>
    supervisor.adopt(instance, run, pid, tree),
  updateRun: updateProcessRun,
  onSettled: cleanupOrphanNumaCgroups,
});
