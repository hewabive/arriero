import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { sourceFixture } from "../test/update-input.js";
import { inputPolicy } from "./input-policy.js";
import { inspectInput, sourceName } from "./input.js";
import { releaseHost } from "./release-host.js";

const app: string = releaseHost.app;
const prefix = app.toUpperCase().replaceAll("-", "_");
const entry = new URL("../db/index.ts", import.meta.url).href;

function start(root: string) {
  const source = [
    "import { migrate, sqlite } from " + JSON.stringify(entry),
    "migrate()",
    ...(app === "arriero"
      ? [
          "import { runMigrations } from " +
            JSON.stringify(
              new URL("../migrations/index.ts", import.meta.url).href,
            ),
          "if(!runMigrations().confirmed) throw new Error('Migration failed')",
        ]
      : []),
    "sqlite.close()",
  ].join("\n");
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-"],
    {
      input: source,
      env: {
        HOME: root,
        PATH: process.env.PATH,
        [prefix + "_HOME"]: root,
        [prefix + "_INSTALLATION_DIR"]: root,
        [prefix + "_DATA_DIR"]: join(root, "data"),
        [prefix + "_CONFIG_DIR"]: join(root, "data/config"),
        ARRIERO_TEST_ROOT: root,
      },
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      timeout: 30000,
      encoding: "utf8",
    },
  );
}

test("an existing unsupported database is refused before any conversion or rename", (t) => {
  const root = mkdtempSync(join(tmpdir(), app + "-rejected-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(data);
  const original = join(data, sourceFixture.database);
  const input = new Database(original);
  input.exec(sourceFixture.schema);
  input.exec(sourceFixture.unsupported);
  input.close();
  const before = readFileSync(original);
  const attempt = start(root);
  assert.notEqual(attempt.status, 0);
  assert.match(attempt.stderr, sourceFixture.refusal);
  assert.deepEqual(readFileSync(original), before);
  assert.ok(!existsSync(join(data, ".update-state.json")));
});

test("the historical input survives migration and a second cold start", (t) => {
  assert.equal(inputPolicy.app, app);
  const root = mkdtempSync(join(tmpdir(), app + "-adopt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(join(data, "config"), { recursive: true });
  const original = join(data, sourceFixture.database);
  const input = new Database(original);
  input.exec(sourceFixture.schema);
  const before = input.serialize();
  assert.equal(inspectInput(input, inputPolicy).version, inputPolicy.minimum);
  assert.deepEqual(input.serialize(), before);
  input.close();
  for (let i = 0; i < 2; i++) {
    const boot = start(root);
    assert.equal(boot.status, 0, boot.stderr + boot.stdout);
    const current = new Database(join(data, app + ".db"), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      assert.equal(
        current.prepare(sourceFixture.query).pluck().get(),
        sourceFixture.expected,
      );
      const report = inspectInput(current, inputPolicy);
      assert.equal(report.version, inputPolicy.maximum);
      assert.deepEqual(report.pending ?? [], []);
      assert.equal(current.pragma("quick_check", { simple: true }), "ok");
    } finally {
      current.close();
    }
  }
  if (original !== join(data, app + ".db")) assert.ok(!existsSync(original));
});

test("ambiguous names and orphan SQLite journals cannot be adopted", () => {
  const policy = { ...inputPolicy, legacy: "previous" };
  assert.throws(() => sourceName(policy, () => true), /Ambiguous/);
  for (const suffix of ["-wal", "-shm", "-journal"])
    assert.throws(
      () =>
        sourceName(
          policy,
          (name) => name === app + ".db" || name === "previous.db" + suffix,
        ),
      /sidecars/,
    );
});
