import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

import { config } from "../config.js";
import { runGit } from "../git/process.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { readValidatedJsonFile } from "../utils/json-file.js";
import { resolveUiLayout } from "./plan.js";

export const UI_BUILD_STATE_FILE = resolve(
  config.dataDir,
  "ui-build-state.json",
);

const UiBuildStateSchema = z.record(z.string(), z.string());

export type UiTreeState = { treeHash: string | null; clean: boolean };

export type UiInstallEvaluation =
  | { skip: true; treeHash: string; uiDir: string }
  | { skip: false; runReason: string; state: UiTreeState; uiDir: string };

let cache: Map<string, string> | null = null;

function load(): Map<string, string> {
  if (cache) {
    return cache;
  }
  const stored = readValidatedJsonFile(
    UI_BUILD_STATE_FILE,
    UiBuildStateSchema,
    "UI build state",
  );
  const map = new Map(Object.entries(stored ?? {}));
  cache = map;
  return map;
}

export function storedUiTreeHash(repoPath: string): string | null {
  return load().get(resolve(repoPath)) ?? null;
}

export function recordUiTreeHash(repoPath: string, treeHash: string): void {
  const map = load();
  map.set(resolve(repoPath), treeHash);
  atomicWriteFile(
    UI_BUILD_STATE_FILE,
    `${JSON.stringify(Object.fromEntries(map), null, 2)}\n`,
  );
}

export function resetUiBuildStateCacheForTests(): void {
  cache = null;
}

export async function readUiTreeState(
  repoPath: string,
  sourceTree: string,
): Promise<UiTreeState> {
  let treeHash: string | null = null;
  try {
    const result = await runGit(repoPath, ["rev-parse", `HEAD:${sourceTree}`]);
    treeHash = result.stdout.trim() || null;
  } catch {
    return { treeHash: null, clean: false };
  }
  try {
    const status = await runGit(repoPath, [
      "status",
      "--porcelain",
      "--",
      sourceTree,
    ]);
    return { treeHash, clean: status.stdout.trim() === "" };
  } catch {
    return { treeHash, clean: false };
  }
}

export function uiInstallRunReason(
  state: UiTreeState,
  stored: string | null,
  distExists: boolean,
): string | null {
  if (!state.treeHash) {
    return "UI tree hash is unavailable";
  }
  if (!state.clean) {
    return "UI source tree has local modifications";
  }
  if (!distExists) {
    return "UI dist is missing";
  }
  if (stored === null) {
    return "no recorded UI build for this checkout";
  }
  if (stored !== state.treeHash) {
    return "UI source tree changed since the last UI build";
  }
  return null;
}

export async function evaluateUiInstall(
  repoPath: string,
): Promise<UiInstallEvaluation> {
  const { uiDir, sourceTree } = resolveUiLayout(repoPath);
  const state = await readUiTreeState(repoPath, sourceTree);
  const runReason = uiInstallRunReason(
    state,
    storedUiTreeHash(repoPath),
    existsSync(resolve(uiDir, "dist", "index.html")),
  );
  if (runReason === null && state.treeHash) {
    return { skip: true, treeHash: state.treeHash, uiDir };
  }
  return {
    skip: false,
    runReason: runReason ?? "UI tree hash is unavailable",
    state,
    uiDir,
  };
}
