import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { updateAdapter } from "./adapter.js";
import { detectRunMode, getAppVersion, isSupervised } from "./version.js";

test("detectRunMode classifies tsx dev entrypoints as dev", () => {
  assert.equal(detectRunMode("/home/u/repo/apps/api/src/index.ts"), "dev");
});

test("detectRunMode classifies compiled dist entrypoints as serve", () => {
  assert.equal(detectRunMode("/home/u/repo/apps/api/dist/index.js"), "serve");
  assert.equal(detectRunMode("C:\\app\\apps\\api\\dist\\index.js"), "serve");
});

test("detectRunMode is unknown for anything else", () => {
  assert.equal(detectRunMode(undefined), "unknown");
  assert.equal(detectRunMode("/usr/bin/node"), "unknown");
  assert.equal(detectRunMode("/home/u/repo/dist/worker.js"), "unknown");
});

test("isSupervised reflects the systemd INVOCATION_ID marker", () => {
  assert.equal(isSupervised({}), false);
  assert.equal(isSupervised({ INVOCATION_ID: "abc123" }), true);
});

test("version polling detects changes without refreshing the Git index", (t) => {
  const root = mkdtempSync(join(tmpdir(), "update-status-"));
  const previous = updateAdapter.rootDir;
  t.after(() => {
    updateAdapter.rootDir = previous;
    rmSync(root, { recursive: true, force: true });
  });
  updateAdapter.rootDir = root;
  execFileSync("git", ["init", "--quiet", "--template="], { cwd: root });
  assert.equal(getAppVersion().dirty, false);
  const file = join(root, "example.txt");
  writeFileSync(file, "draft\n");
  assert.equal(getAppVersion().dirty, true);
  execFileSync("git", ["add", "example.txt"], { cwd: root });
  const index = join(root, ".git", "index");
  const before = readFileSync(index);
  utimesSync(file, 1000000000, 1000000000);
  assert.equal(getAppVersion().dirty, true);
  assert.deepEqual(readFileSync(index), before);
});
