import {
  helpComponent,
  type HelpComponent,
  type HelpJob,
  type HelpOperation,
} from "@arriero/core";
import { ConfigBusyError } from "../config-git/busy.js";
import { redactGitOutput } from "../git/process.js";
import { getActiveJob, registerActiveJob } from "../jobs/registry.js";
import { createJobStore } from "../jobs/store.js";
import { newId } from "../utils/id.js";
import { HelpDelivery } from "./help.js";
import { withComponentLock } from "./lock.js";

const domain = "component";
const jobs = createJobStore<HelpJob>({ historyLimit: 32 });

export function startHelpJob(operation: HelpOperation, delivery: HelpDelivery) {
  const component = helpComponent(operation.target.kind);
  if (getActiveJob(domain, component))
    throw new ConfigBusyError("Help job already running");
  const id = newId();
  const controller = new AbortController();
  const log = (message: string) => {
    const job = jobs.get(id);
    if (job) jobs.patch(id, { logLines: [...job.logLines, message] });
  };
  const completion = withComponentLock(component, () =>
    delivery.run(operation, controller.signal, log),
  ).then(
    (result) => {
      jobs.patch(id, {
        status: "succeeded",
        result,
        finishedAt: new Date().toISOString(),
      });
    },
    (error: unknown) => {
      const canceled = controller.signal.aborted;
      const message = canceled
        ? "Component operation canceled"
        : redactGitOutput(
            error instanceof Error ? error.message : String(error),
          ).slice(0, 1024);
      log(message);
      jobs.patch(id, {
        status: canceled ? "canceled" : "failed",
        error: message,
        finishedAt: new Date().toISOString(),
      });
    },
  );
  registerActiveJob({
    domain,
    entityId: component,
    jobId: id,
    completion,
    cancel: () => controller.abort(),
  });
  return jobs.insert({
    id,
    operation,
    component,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    logLines: [],
    result: null,
  });
}

export function getHelpJob(id: string) {
  return jobs.get(id);
}

export function cancelHelpJob(id: string) {
  const job = jobs.get(id);
  if (!job) return null;
  const active = getActiveJob(domain, job.component);
  if (active?.jobId === id) active.cancel();
  return job;
}

export function latestHelpJob(component: HelpComponent) {
  return jobs.list(32).find((job) => job.component === component) ?? null;
}
