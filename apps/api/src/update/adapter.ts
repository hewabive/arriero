import { config, updateBoot } from "../config.js";
import { traceBlockingSection } from "../system/event-loop.js";
import { beginApiProxyDrain } from "../proxy/drain.js";
import { apiProxyInflight } from "../proxy/inflight.js";
import { apiProxyStreamSessions } from "../proxy/stream-session.js";
import { newId } from "../utils/id.js";

export { AppVersionSchema } from "@arriero/core";
export type {
  AppRunMode,
  AppVersion,
  UpdateJob,
  UpdateJobStart,
  UpdateJobStatus,
  UpdateJobStep,
  UpdateJobStepName,
  UpdateLogTail,
} from "@arriero/core";

export const updateAdapter = {
  appName: "arriero",
  rootDir: config.releaseRoot,
  updateSnapshot: null,
  updateBoot,
  traceBlockingSection,
  logsDir: config.logsDir,
  newJobId: (): string => newId(),
  beforeMerge: (): Promise<null> => Promise.resolve(null),
  beforeRestart: (): Promise<void> =>
    new Promise((resolve) => {
      beginApiProxyDrain();
      const deadline = Date.now() + config.update.drainTimeoutMs;
      const poll = setInterval(() => {
        const nonResumable =
          apiProxyInflight.activeCount() - apiProxyStreamSessions.size();
        if (nonResumable > 0 && Date.now() < deadline) {
          return;
        }
        clearInterval(poll);
        resolve();
      }, 500);
      poll.unref?.();
    }),
};
