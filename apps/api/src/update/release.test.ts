import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  checkBuild,
  directTarget,
  fullCommit,
  parseRelease,
  planReleases,
  type Release,
} from "./release.js";
import { startupCheck } from "./startup.js";

const base: Release = {
  schema: 1,
  app: "fixture",
  line: "stable",
  enter: 1,
  leave: 1,
  previous: null,
  needs: 1,
  ships: 1,
  writes: "none",
};
const next = { ...base, leave: 2, ships: 2, writes: "state" as const };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "update-route-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      input,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  git(["init", "--bare", "--quiet", "--template="]);
  function add(
    parent: string | null,
    record: unknown,
    mode = "100644",
    extra = "",
  ) {
    const id = git(["hash-object", "-w", "--stdin"], JSON.stringify(record));
    const tree = git(
      ["mktree"],
      mode + " blob " + id + "\tupdate-route.json\n" + extra,
    );
    return git([
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      "fixture",
    ]);
  }
  const b = add(null, base);
  const c = add(b, base);
  const d = add(c, next);
  const epoch2 = {
    ...base,
    enter: 2,
    leave: 2,
    needs: 2,
    ships: 2,
    previous: d,
  };
  const e = add(d, epoch2);
  const f = add(e, { ...epoch2, leave: 3, writes: "state" });
  const g = add(f, { ...epoch2, enter: 3, leave: 3, previous: f });
  return { root, git, add, b, c, d, e, f, g, epoch2 };
}

test("read a pinned route from regular Git blobs and skip ordinary builds", (t) => {
  const { root, git, b, c, d, e, f, g } = fixture(t);
  const steps = (from: string, to: string) =>
    planReleases(root, base.app, from, to).map((s) => s.commit);
  assert.deepEqual(steps(b, g), [d, f, g]);
  assert.deepEqual(steps(e, g), [f, g]);
  assert.deepEqual(steps(f, g), [g]);
  assert.deepEqual(steps(g, g), []);
  assert.equal(directTarget(root, base.app, b, c), c);
  assert.throws(() => directTarget(root, base.app, b, g), new RegExp(d));
  git(["update-ref", "refs/fixtures/stable", g]);
  assert.deepEqual(steps(b, c), [c]);
  assert.throws(() => steps(g, b));
});

test("reject malformed, missing, foreign, downgraded and non-ancestral transitions", (t) => {
  const { root, git, add, b, c, d, e, epoch2 } = fixture(t);
  const file = git(["hash-object", "-w", "--stdin"], "tracked");
  const tree = git(["mktree"], "100644 blob " + file + "\tstate.db\n");
  for (const entry of [
    "100644 blob " + file + "\t.env\n",
    "040000 tree " + tree + "\tdata\n",
    "040000 tree " + tree + "\truntime\n",
  ]) {
    const unsafe = add(c, base, "100644", entry);
    assert.throws(() => planReleases(root, base.app, b, unsafe), /reserved/);
  }
  for (const change of [
    { schema: 2 },
    { app: "foreign" },
    { line: "other" },
    { enter: 0 },
    { leave: 3 },
    { previous: b },
    { writes: "run" },
    { extra: 1 },
    { ships: 0 },
  ]) {
    assert.throws(() => parseRelease({ ...base, ...change }, base.app));
  }
  assert.equal(fullCommit("HEAD"), false);
  for (const bad of [
    add(c, base, "120000"),
    add(c, base, "100755"),
    add(c, { ...base, needs: 2, ships: 2 }),
    add(c, epoch2),
    add(d, { ...epoch2, previous: c }),
    add(d, { ...epoch2, previous: "f".repeat(40) }),
    add(c, "x".repeat(16500)),
  ]) {
    assert.throws(() => planReleases(root, base.app, b, bad));
  }
  assert.throws(() => planReleases(root, base.app, e, add(e, base)));
  assert.throws(() =>
    planReleases(root, base.app, e, add(e, { ...epoch2, previous: c })),
  );
});

test("a legacy distribution accepts the adoption release but refuses an incompatible overlay", (t) => {
  const { root, epoch2 } = fixture(t);
  const manifest = join(root, "update-route.json");
  const dist = join(root, "apps/api/dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(manifest, JSON.stringify(epoch2));
  checkBuild(root, base.app);
  writeFileSync(join(dist, "index.js"), "");
  assert.throws(() => checkBuild(root, base.app), /MANUAL_UPGRADE_REQUIRED/);
  writeFileSync(manifest, JSON.stringify(base));
  checkBuild(root, base.app);
});

test("startup rejects unsupported data before writes and verifies the confirmed storage", (t) => {
  const { root, b, c, epoch2 } = fixture(t);
  const data = join(root, "data");
  const config = join(data, "config");
  const receipt = join(data, ".update-state.json");
  assert.throws(() => startupCheck(data, config, epoch2, b), /adoption/);
  assert.throws(() => startupCheck(data, config, next, b), /backed-up/);
  assert.equal(existsSync(data), false);
  const boot = startupCheck(data, config, base, b);
  assert.equal(boot.current(), false);
  mkdirSync(config, { recursive: true });
  writeFileSync(join(data, "fixture.db"), "");
  boot.confirm();
  assert.equal(boot.current(), true);
  renameSync(config, config + "-old");
  mkdirSync(config);
  assert.equal(boot.current(), false);
  assert.throws(() => startupCheck(data, config, base, c), /Storage changed/);
  const recheck = startupCheck(data, config, base, b);
  assert.equal(recheck.current(), false);
  recheck.confirm();
  assert.equal(recheck.current(), true);
  const db = join(data, "fixture.db");
  renameSync(db, db + "-backup");
  assert.throws(() => startupCheck(data, config, base, b), /ENOENT/);
  assert.equal(existsSync(db), false);
  writeFileSync(db, "replacement");
  assert.throws(() => startupCheck(data, config, base, c), /Storage changed/);
  const record = JSON.parse(readFileSync(receipt, "utf8"));
  writeFileSync(receipt, "null");
  assert.throws(() => startupCheck(data, config, base, c));
  for (const change of [
    { app: "other" },
    { epoch: 2 },
    { schema: 99 },
    { reader: 0 },
    { commit: null },
    { extra: true },
  ]) {
    const text = JSON.stringify({ ...record, ...change });
    writeFileSync(receipt, text);
    assert.throws(() => startupCheck(data, config, base, c));
    assert.equal(readFileSync(receipt, "utf8"), text);
  }
});
