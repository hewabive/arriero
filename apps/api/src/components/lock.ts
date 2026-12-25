import {
  ConfigBusyError,
  getActiveConfigGitOperation,
} from "../config-git/state.js";

const active = new Set<string>();

export function componentOperationsActive() {
  return active.size > 0;
}

export function assertComponentIdle(component: string) {
  if (active.has(component))
    throw new ConfigBusyError(
      `A component operation is already running for ${component}`,
    );
  if (getActiveConfigGitOperation())
    throw new ConfigBusyError("Configuration Git operation in progress");
}

export function withComponentLock<T>(
  component: string,
  work: () => Promise<T>,
): Promise<T> {
  assertComponentIdle(component);
  active.add(component);
  return Promise.resolve()
    .then(work)
    .finally(() => active.delete(component));
}
