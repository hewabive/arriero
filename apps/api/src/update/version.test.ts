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
import {
  detectRunMode,
  getAppVersion,
  isSupervised,
  matchesCheckout,
} from "./version.js";

test("rollback checks the clean merged tip independently of the older running build", (t) => {
  const root = mkdtempSync(join(tmpdir(), "update-rollback-"));
  const previous = updateAdapter.rootDir;
  t.after(() => {
    updateAdapter.rootDir = previous;
    rmSync(root, { recursive: true, force: true });
  });
  updateAdapter.rootDir = root;
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  git("init", "--quiet", "--template=");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  const branch = git("symbolic-ref", "--short", "HEAD"),
    commit = git("rev-parse", "HEAD");
  assert.equal(getAppVersion().canUpdate, false);
  assert.equal(matchesCheckout(branch, commit), true);
  assert.equal(matchesCheckout("other", commit), false);
  assert.equal(matchesCheckout(branch, "0".repeat(40)), false);
  writeFileSync(join(root, "draft"), "edit");
  assert.equal(matchesCheckout(branch, commit), false);
});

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
