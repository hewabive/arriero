import { createWriteStream, type WriteStream } from "node:fs";
import { resolve } from "node:path";

import { collectCommand, runLoggedCommand } from "../jobs/exec.js";
import { markJobStep } from "../jobs/steps.js";
import { updateAdapter } from "./adapter.js";
import type {
  UpdateJob,
  UpdateJobStart,
  UpdateJobStep,
  UpdateJobStepName,
} from "./adapter.js";
import {
  createUpdateJob,
  getUpdateJob,
  patchUpdateJob,
  updateJobs,
} from "./repository.js";
import { directTarget, verifyBuild, planReleases } from "./release.js";
import {
  checkForUpdate,
  currentCommit,
  getAppVersion,
  matchesCheckout,
} from "./version.js";

const RESTART_DELAY_MS = 800;

type RunningUpdate = {
  jobId: string;
  controller: AbortController;
  canceled: boolean;
  changingFiles: boolean;
};

function nowIso() {
  return new Date().toISOString();
}

const PIPELINE_STEPS: UpdateJobStepName[] = ["git-pull", "install", "build"];

function commandForStep(step: UpdateJobStepName, target: string): string[] {
  switch (step) {
    case "git-pull":
      return ["git", "merge", "--ff-only", "--no-overwrite-ignore", target];
    case "install":
      return ["pnpm", "install", "--frozen-lockfile"];
    case "build":
      return ["pnpm", "build"];
    default:
      throw new Error(`no command for step: ${step}`);
  }
}

export function updateStepEnvironment(
  step: UpdateJobStepName,
  baseEnvironment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (step !== "install") {
    return baseEnvironment;
  }
  return { ...baseEnvironment, CI: "true" };
}

export function scheduleProcessRestart(): void {
  const fire = () => {
    try {
      process.kill(process.pid, "SIGTERM");
    } catch {
      process.exit(0);
    }
  };
  void updateAdapter.beforeRestart().finally(() => {
    setTimeout(fire, RESTART_DELAY_MS).unref?.();
  });
}

function plannedSteps(willRestart: boolean): UpdateJobStep[] {
  const names: UpdateJobStepName[] = ["snapshot", ...PIPELINE_STEPS];
  if (willRestart) {
    names.push("restart");
  }
  return names.map((name) => ({
    name,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    exitCode: null,
  }));
}

class UpdateRunner {
  async plan() {
    if (this.isRunning()) throw new Error("An update is already running");
    const { version, fetchError } = await checkForUpdate();
    if (fetchError) throw new Error("Update fetch failed: " + fetchError);
    const { commit: from, upstreamCommit: target, bootId: boot } = version;
    if (
      !from ||
      !target ||
      !boot ||
      !version.canUpdate ||
      version.dirty ||
      !version.branch ||
      version.confirmedCommit !== from
    )
      throw new Error(
        version.updateBlockedReason ??
          "No clean, confirmed source and upstream",
      );
    const steps = planReleases(
      updateAdapter.rootDir,
      updateAdapter.appName,
      from,
      target,
    );
    return {
      from,
      target,
      boot,
      steps,
      automatic:
        steps.length === 1 &&
        steps[0]?.writes === "none" &&
        steps[0].enter === steps[0].leave,
    };
  }

  private running: RunningUpdate | null = null;

  isRunning(): boolean {
    return this.running !== null;
  }

  start(
    input: UpdateJobStart,
    expected?: { from: string; target: string; boot: string },
  ): UpdateJob {
    if (this.isRunning()) {
      throw new Error("An update is already running");
    }
    this.running = null;

    const version = getAppVersion();
    if (!version.canUpdate) {
      throw new Error(
        version.updateBlockedReason ??
          "update is not available in this run mode",
      );
    }
    if (version.dirty) {
      throw new Error(
        `the ${updateAdapter.appName} working tree is dirty; commit or discard changes before updating (git pull --ff-only would fail)`,
      );
    }

    if (
      !version.commit ||
      !version.branch ||
      (expected &&
        (expected.from !== version.commit ||
          version.bootId !== expected.boot ||
          expected.from === expected.target))
    )
      throw new Error("The update source has changed or has no branch");
    if (
      updateAdapter.updateBoot.commit !== version.commit ||
      !updateAdapter.updateBoot.current()
    )
      throw new Error(
        "Current startup is unconfirmed. Verify configuration and restart the built application.",
      );
    const willRestart = input.restart && version.supervised;
    const job = createUpdateJob({
      steps: plannedSteps(willRestart),
      fromCommit: version.commit,
      willRestart,
      startedAt: nowIso(),
      logPath: resolve(updateAdapter.logsDir, `update-${Date.now()}.log`),
    });

    this.running = {
      jobId: job.id,
      controller: new AbortController(),
      canceled: false,
      changingFiles: false,
    };
    patchUpdateJob(job.id, {
      fromBoot: updateAdapter.updateBoot.bootId,
      toCommit: expected?.target ?? null,
    });
    void this.run(job.id, version.branch, expected?.target);
    return getUpdateJob(job.id)!;
  }

  cancel(id: string): UpdateJob | null {
    if (this.running?.jobId !== id) {
      return getUpdateJob(id);
    }
    if (this.running.changingFiles) return getUpdateJob(id);
    this.running.canceled = true;
    this.running.controller.abort();
    return patchUpdateJob(id, {
      status: "canceled",
      currentStep: null,
      finishedAt: nowIso(),
      error: "canceled by user",
    });
  }

  private isCanceled(jobId: string): boolean {
    return this.running?.jobId === jobId && this.running.canceled;
  }

  private async run(jobId: string, branch: string, expected?: string) {
    const job = getUpdateJob(jobId);
    if (!job) {
      this.running = null;
      return;
    }

    const logStream = createWriteStream(job.logPath, { flags: "a" });
    logStream.write(`# ${updateAdapter.appName} update ${job.startedAt}\n`);
    logStream.write(`# repo: ${updateAdapter.rootDir}\n`);
    logStream.write(`# from commit: ${job.fromCommit ?? "unknown"}\n`);
    logStream.write(`# restart after build: ${job.willRestart}\n\n`);

    const fromCommit = job.fromCommit;
    let merged: string | null = null;

    try {
      this.markStep(jobId, "snapshot", {
        status: "running",
        startedAt: nowIso(),
      });
      const { rootDir, appName } = updateAdapter;
      const { version, fetchError } = await checkForUpdate();
      if (this.isCanceled(jobId)) {
        this.finishCanceled(jobId);
        logStream.end();
        this.clearRunning(jobId);
        return;
      }
      if (fetchError) throw new Error("Update fetch failed: " + fetchError);
      if (
        !fromCommit ||
        version.commit !== fromCommit ||
        version.branch !== branch ||
        !version.canUpdate ||
        version.dirty ||
        !version.upstreamCommit ||
        (expected && version.upstreamCommit !== expected)
      )
        throw new Error("Source or upstream changed. Check for updates again.");
      const target = directTarget(
        rootDir,
        appName,
        fromCommit,
        version.upstreamCommit,
      );
      verifyBuild(rootDir, appName, fromCommit);
      if (!updateAdapter.updateBoot.current())
        throw new Error(
          "The built API does not match the checkout. Rebuild and restart before updating.",
        );
      patchUpdateJob(jobId, { toCommit: target });
      logStream.write("# verified target " + target + "\n");
      const signal = this.running?.controller.signal;
      const capacity = await collectCommand(
        process.execPath,
        [
          resolve(rootDir, "scripts/update-space.mjs"),
          JSON.stringify({
            inPlace: true,
            target,
            snapshot: updateAdapter.updateSnapshot,
          }),
        ],
        { cwd: rootDir, signal },
      );
      signal?.throwIfAborted();
      if (capacity.exitCode !== 0 || !capacity.stdout.length)
        throw new Error(
          "Update space check failed. " +
            capacity.stderr.toString().trim().slice(-2048),
        );
      logStream.write(capacity.stdout);
      const backup = await updateAdapter.beforeMerge();
      if (backup) logStream.write("# database backup: " + backup + "\n");
      if (this.isCanceled(jobId)) {
        this.finishCanceled(jobId);
        logStream.end();
        this.clearRunning(jobId);
        return;
      }
      if (
        !matchesCheckout(branch, fromCommit) ||
        !updateAdapter.updateBoot.current()
      )
        throw new Error("Installation changed during update preparation");
      this.markStep(jobId, "snapshot", {
        status: "succeeded",
        startedAt: nowIso(),
        finishedAt: nowIso(),
        exitCode: 0,
      });

      for (const step of PIPELINE_STEPS) {
        if (this.isCanceled(jobId)) {
          this.finishCanceled(jobId);
          logStream.end();
          this.clearRunning(jobId);
          return;
        }

        if (this.running) this.running.changingFiles = true;
        const command = commandForStep(step, target);
        this.markStep(jobId, step, { status: "running", startedAt: nowIso() });
        const environment = updateStepEnvironment(step);
        const environmentPrefix = step === "install" ? "CI=true " : "";
        logStream.write(`$ ${environmentPrefix}${command.join(" ")}\n`);
        const exitCode = await this.runStep(command, logStream, environment);

        if (this.isCanceled(jobId)) {
          this.markStep(jobId, step, {
            status: "failed",
            finishedAt: nowIso(),
            exitCode,
          });
          this.finishCanceled(jobId);
          logStream.end();
          this.clearRunning(jobId);
          return;
        }

        if (exitCode !== 0) {
          this.markStep(jobId, step, {
            status: "failed",
            finishedAt: nowIso(),
            exitCode,
          });
          await this.rollback(fromCommit, merged, branch, logStream);
          this.finish(jobId, "failed", `${step} exited with code ${exitCode}`);
          logStream.end();
          this.clearRunning(jobId);
          return;
        }

        if (!matchesCheckout(branch, target))
          throw new Error("Checkout does not match the pinned update target");
        if (step === "git-pull") merged = target;
        this.markStep(jobId, step, {
          status: "succeeded",
          finishedAt: nowIso(),
          exitCode,
        });
        logStream.write(`\n# ${step} completed\n\n`);
      }

      const toCommit = currentCommit();
      verifyBuild(rootDir, appName, target);
      if (toCommit !== target || !updateAdapter.updateBoot.current())
        throw new Error("Update build identity mismatch");
      patchUpdateJob(jobId, { toCommit });
      logStream.write(`# updated ${fromCommit ?? "?"} -> ${toCommit ?? "?"}\n`);

      if (job.willRestart) {
        this.markStep(jobId, "restart", {
          status: "running",
          startedAt: nowIso(),
        });
        patchUpdateJob(jobId, { toCommit });
        logStream.write(
          "\n# build complete; restarting to apply (systemd will bring the process back up)\n",
        );
        logStream.end();
        scheduleProcessRestart();
        return;
      }

      this.finish(jobId, "succeeded", null, toCommit);
      logStream.write(
        "\n# update complete; restart the process to apply the new code\n",
      );
      logStream.end();
      this.clearRunning(jobId);
    } catch (error) {
      if (this.isCanceled(jobId)) {
        this.finishCanceled(jobId);
        logStream.end();
        this.clearRunning(jobId);
        return;
      }
      logStream.write(`\n# error: ${(error as Error).message}\n`);
      const active = getUpdateJob(jobId)?.steps.find(
        (step) => step.status === "running",
      );
      if (active)
        this.markStep(jobId, active.name, {
          status: "failed",
          finishedAt: nowIso(),
        });
      await this.rollback(fromCommit, merged, branch, logStream);
      this.finish(jobId, "failed", (error as Error).message);
      logStream.end();
      this.clearRunning(jobId);
    }
  }

  private async rollback(
    fromCommit: string | null,
    merged: string | null,
    branch: string,
    logStream: WriteStream,
  ) {
    if (!fromCommit || !merged || merged === fromCommit) {
      return;
    }
    if (!matchesCheckout(branch, merged)) {
      logStream.write(
        "# source changed during update, automatic rollback refused\n",
      );
      return;
    }
    logStream.write(
      `\n# rolling back source to ${fromCommit} (step failed; not restarting)\n`,
    );
    try {
      const result = await runLoggedCommand(
        ["git", "reset", "--keep", fromCommit],
        {
          log: logStream,
          cwd: updateAdapter.rootDir,
        },
      );
      if (result.exitCode !== 0)
        logStream.write(
          "# rollback failed, inspect checkout before restarting\n",
        );
    } catch (error) {
      logStream.write(`# rollback failed: ${(error as Error).message}\n`);
    }
  }

  private markStep(
    jobId: string,
    name: UpdateJobStepName,
    patch: Partial<Omit<UpdateJobStep, "name">>,
  ): UpdateJob {
    return markJobStep<UpdateJobStep, UpdateJob>(
      updateJobs,
      jobId,
      name,
      patch,
    );
  }

  private finish(
    jobId: string,
    status: "succeeded" | "failed",
    error: string | null,
    toCommit: string | null = null,
  ) {
    patchUpdateJob(jobId, {
      status,
      currentStep: null,
      finishedAt: nowIso(),
      error,
      ...(toCommit !== null ? { toCommit } : {}),
    });
  }

  private finishCanceled(jobId: string) {
    patchUpdateJob(jobId, {
      status: "canceled",
      currentStep: null,
      finishedAt: nowIso(),
      error: "canceled by user",
    });
  }

  private clearRunning(jobId: string) {
    if (this.running?.jobId === jobId) {
      this.running = null;
    }
  }

  private async runStep(
    command: string[],
    logStream: WriteStream,
    environment: NodeJS.ProcessEnv,
  ): Promise<number> {
    const signal = this.running?.controller.signal;
    const result = await runLoggedCommand(command, {
      log: logStream,
      cwd: updateAdapter.rootDir,
      env: environment,
      ...(signal ? { signal } : {}),
    });
    return result.exitCode;
  }
}

export const updateRunner = new UpdateRunner();
