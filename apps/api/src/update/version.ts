import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { collectCommand } from "../jobs/exec.js";
import { AppVersionSchema, updateAdapter } from "./adapter.js";
import { directTarget } from "./release.js";
import type { AppRunMode, AppVersion } from "./adapter.js";

const FETCH_TIMEOUT_MS = 20_000;

function nowIso() {
  return new Date().toISOString();
}

export function detectRunMode(argv1: string | undefined): AppRunMode {
  if (!argv1) {
    return "unknown";
  }
  if (argv1.endsWith(".ts")) {
    return "dev";
  }
  if (/[\\/]dist[\\/]index\.js$/.test(argv1)) {
    return "serve";
  }
  return "unknown";
}

export function isSupervised(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.INVOCATION_ID);
}

function runGit(args: string[]): string {
  return updateAdapter.traceBlockingSection(
    `update:git-${args[0] ?? "unknown"}`,
    () =>
      execFileSync("git", ["--no-optional-locks", ...args], {
        cwd: updateAdapter.rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
  );
}

function tryGit(args: string[]): string | null {
  try {
    return runGit(args) || null;
  } catch {
    return null;
  }
}

function isGitRepo(): boolean {
  if (existsSync(resolve(updateAdapter.rootDir, ".git"))) {
    return true;
  }
  try {
    runGit(["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

type UpdateCheck = {
  source: string | null;
  advice: string | null;
  behindCount: number | null;
  upstreamCommit: string | null;
  lastCheckedAt: string;
};

let lastCheck: UpdateCheck | null = null;

function updateBlockedReason(mode: AppRunMode, repo: boolean): string | null {
  if (!repo) {
    return "not a git checkout; update from the UI is unavailable";
  }
  if (mode === "dev") {
    return "running in dev mode (tsx/vite hot-reload); update from the UI needs the serve deployment under systemd — use git pull manually";
  }
  if (mode === "unknown") {
    return "could not detect the run mode; update from the UI needs the serve deployment under systemd";
  }
  return null;
}

export function getAppVersion(): AppVersion {
  const repo = isGitRepo();
  const branchRaw = repo ? tryGit(["rev-parse", "--abbrev-ref", "HEAD"]) : null;
  let dirty = false;
  let statusFailed = false;
  if (repo) {
    try {
      dirty = runGit(["status", "--porcelain"]).length > 0;
    } catch {
      statusFailed = true;
    }
  }
  const mode = detectRunMode(process.argv[1]);
  const commit = repo ? tryGit(["rev-parse", "HEAD"]) : null;
  const boot = updateAdapter.updateBoot;
  let confirmedCommit: string | null = null;
  try {
    if (boot.current()) confirmedCommit = boot.commit;
  } catch (error) {
    process.emitWarning(
      "Unable to verify update receipt: " + (error as Error).message,
    );
  }
  const blocked = statusFailed
    ? "git status failed; cannot establish a clean checkout"
    : (updateBlockedReason(mode, repo) ??
      (!commit || confirmedCommit !== commit
        ? "Running build is unconfirmed. Check migrations, rebuild or restart."
        : null));
  const behindCount = lastCheck?.behindCount ?? null;
  return AppVersionSchema.parse({
    commit,
    bootId: boot.bootId,
    confirmedCommit,
    updateAdvice: lastCheck?.source === commit ? lastCheck.advice : null,
    shortCommit: repo ? tryGit(["rev-parse", "--short", "HEAD"]) : null,
    committedAt: repo ? tryGit(["log", "-1", "--format=%cI"]) : null,
    branch: branchRaw && branchRaw !== "HEAD" ? branchRaw : null,
    dirty,
    isGitRepo: repo,
    mode,
    supervised: isSupervised(),
    canUpdate: blocked === null,
    updateBlockedReason: blocked,
    behindCount,
    upstreamCommit: lastCheck?.upstreamCommit ?? null,
    updateAvailable: behindCount !== null && behindCount > 0,
    lastCheckedAt: lastCheck?.lastCheckedAt ?? null,
  });
}

export function matchesCheckout(branch: string, commit: string): boolean {
  try {
    return (
      runGit(["symbolic-ref", "--short", "HEAD"]) === branch &&
      runGit(["rev-parse", "--verify", "HEAD"]) === commit &&
      runGit(["status", "--porcelain"]) === ""
    );
  } catch (error) {
    process.emitWarning(
      "Unable to verify the update checkout: " + (error as Error).message,
    );
    return false;
  }
}

export function currentCommit(): string | null {
  return isGitRepo() ? tryGit(["rev-parse", "HEAD"]) : null;
}

async function runGitFetch(): Promise<void> {
  const result = await collectCommand("git", ["fetch", "--quiet"], {
    cwd: updateAdapter.rootDir,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oConnectTimeout=10",
    },
    timeoutMs: FETCH_TIMEOUT_MS,
    maxOutputBytes: 65536,
  });
  if (result.timedOut) {
    throw new Error(`git fetch timed out after ${FETCH_TIMEOUT_MS / 1000}s`);
  }
  if (result.signal) {
    throw new Error(`git fetch terminated by ${result.signal}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(
      result.stderr.toString("utf8").trim() ||
        `git fetch exited with code ${result.exitCode}`,
    );
  }
}

export async function checkForUpdate(): Promise<{
  version: AppVersion;
  fetchError: string | null;
}> {
  let fetchError: string | null = null;
  if (isGitRepo()) {
    try {
      await runGitFetch();
    } catch (error) {
      fetchError = (error as Error).message;
    }
    const upstream =
      fetchError === null ? tryGit(["rev-parse", "--verify", "@{u}"]) : null;
    let behindCount: number | null = null;
    if (upstream) {
      const count = tryGit(["rev-list", "--count", "HEAD.." + upstream]);
      const parsed = count !== null ? Number(count) : Number.NaN;
      behindCount = Number.isFinite(parsed) ? parsed : null;
    }
    const source = currentCommit();
    let advice: string | null = null;
    if (
      source &&
      upstream &&
      source !== upstream &&
      updateAdapter.updateBoot.commit === source
    ) {
      try {
        directTarget(
          updateAdapter.rootDir,
          updateAdapter.appName,
          source,
          upstream,
        );
      } catch (error) {
        advice = (error as Error).message;
      }
    }
    lastCheck = {
      source,
      advice,
      behindCount,
      upstreamCommit: upstream,
      lastCheckedAt: nowIso(),
    };
  }
  return { version: getAppVersion(), fetchError };
}
