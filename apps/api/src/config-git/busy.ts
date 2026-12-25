import { componentOperationsActive } from "../components/lock.js";
import { getActiveJob } from "../jobs/registry.js";
import { anySourceRepositoryOperationActive } from "../sources/state.js";

import { ConfigBusyError } from "./state.js";
export { ConfigBusyError };

export function assertNoBlockingBackgroundWork(action: string): void {
  if (componentOperationsActive())
    throw new ConfigBusyError(
      `cannot ${action} configuration during a component operation`,
    );
  if (getActiveJob("build")) {
    throw new ConfigBusyError(
      `cannot ${action} configuration while a build is running`,
    );
  }
  if (getActiveJob("envs")) {
    throw new ConfigBusyError(
      `cannot ${action} configuration while an environment install is running`,
    );
  }
  if (anySourceRepositoryOperationActive()) {
    throw new ConfigBusyError(
      `cannot ${action} configuration while a source repository operation is running`,
    );
  }
}
