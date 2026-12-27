import {
  UpdatePreparationSchema,
  type UpdatePreparation,
  type UpdatePreparationRequest,
} from "@arriero/core";
import { redactGitOutput } from "../git/process.js";
import { getActiveJob, registerActiveJob } from "../jobs/registry.js";
import { createJobStore } from "../jobs/store.js";
import { updateAdapter } from "./adapter.js";
import { prepareUpdate } from "./prepare.js";
import { updateRunner } from "./runner.js";
import { getAppVersion } from "./version.js";

const domain = "update-preparation";
const jobs = createJobStore<UpdatePreparation>({ historyLimit: 10 });

export function preparingUpdate() {
  return getActiveJob(domain) !== null;
}

export function startPreparation(input: UpdatePreparationRequest) {
  if (preparingUpdate() || updateRunner.isRunning())
    throw new Error("An update or preparation is already running");
  const { from, target, boot, offline } = input;
  const current = getAppVersion();
  if (
    !current.canUpdate ||
    current.dirty ||
    !current.branch ||
    current.commit !== from ||
    current.confirmedCommit !== from ||
    current.bootId !== boot ||
    target === from
  )
    throw new Error(
      "Expected a clean, confirmed source and a different target",
    );
  const authorize = () => {
    if (!updateAdapter.updateBoot.current())
      throw new Error("The running installation changed during preparation");
  };
  const id = updateAdapter.newJobId();
  const controller = new AbortController();
  const job = jobs.insert(
    UpdatePreparationSchema.parse({
      id,
      from,
      target,
      offline,
      status: "running",
      phase: "planning",
      step: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      directory: null,
    }),
  );
  const completion = prepareUpdate({
    root: updateAdapter.rootDir,
    from,
    target,
    offline,
    signal: controller.signal,
    progress: (phase, step) => {
      jobs.patch(id, { phase, step });
    },
    authorize,
  }).then(
    (directory) => {
      jobs.patch(id, {
        status: "succeeded",
        phase: "prepared",
        directory,
        finishedAt: new Date().toISOString(),
      });
    },
    (error: unknown) => {
      const canceled = controller.signal.aborted;
      jobs.patch(id, {
        status: canceled ? "canceled" : "failed",
        error: canceled
          ? "Preparation canceled"
          : redactGitOutput(
              error instanceof Error ? error.message : String(error),
            ),
        finishedAt: new Date().toISOString(),
      });
    },
  );
  registerActiveJob({
    domain,
    jobId: id,
    cancel: () => controller.abort(),
    completion,
  });
  return job;
}

export function preparationJob(id: string) {
  return jobs.get(id);
}

export function cancelPreparation(id: string) {
  const active = getActiveJob(domain);
  if (active?.jobId === id) active.cancel();
  return jobs.get(id);
}
