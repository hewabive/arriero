import type { WebappConfigRecord, WebappStopReason } from "@arriero/core";

import { RunReconciler } from "../process/run-reconciler.js";
import { parseWebappLaunchSnapshot } from "./launch.js";
import {
  listOpenWebappRuns,
  updateWebappRun,
  type WebappRun,
} from "./runs-repository.js";
import { webappSupervisor } from "./supervisor.js";

export const webappRunReconciler = new RunReconciler<
  WebappStopReason,
  WebappRun,
  WebappConfigRecord
>({
  listOpenRuns: listOpenWebappRuns,
  definitionName: (run) => run.webappId,
  launchedBinary: (run) =>
    parseWebappLaunchSnapshot(run.launchSnapshot)?.binaryPath,
  adopt: (record, run, pid) => webappSupervisor.adopt(record, run, pid),
  updateRun: updateWebappRun,
});
