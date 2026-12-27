import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { releaseHost } from "./release-host.js";
import Database from "better-sqlite3";
import { sourceFixture } from "../test/update-input.js";

const app: string = releaseHost.app;
const scripts = fileURLToPath(new URL("../../../../scripts/", import.meta.url));
const sqlite = fileURLToPath(
  new URL("../../node_modules/better-sqlite3", import.meta.url),
);

test("an offline route carries every required lockfile and promotes only after a cold install", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "transport-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source");
  const live = join(dir, "live");
  const kit = join(dir, "kit");
  const cache = join(dir, "cache");
  const pnpm = join(dir, "pnpm");
  const env = {
    PATH: dir + ":" + process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    TEST_SERVICE_SECRET: "secret",
  };
  function run(cwd: string, tool: string, ...args: string[]) {
    return execFileSync(tool, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  }
  function git(cwd: string, ...args: string[]) {
    return run(cwd, "git", ...args);
  }
  function offline(cwd: string, ...args: string[]) {
    return JSON.parse(
      run(cwd, process.execPath, join(scripts, "offline-update.mjs"), ...args),
    );
  }
  git(dir, "init", "-q", "--initial-branch=main", "--template=", source);
  writeFileSync(
    join(source, ".gitignore"),
    "node_modules/\ndist/\n.env\ndata/\n",
  );
  const oldName = app === "arriero" ? "llama-manager" : app;
  const packageFile = (name: string) =>
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ name, packageManager: "pnpm@11.17.0" }),
    );
  packageFile(oldName);
  writeFileSync(join(source, "pnpm-workspace.yaml"), "packages: []\n");
  const release = {
    schema: 1,
    app,
    line: "stable",
    enter: 1,
    leave: 1,
    previous: null,
    needs: 1,
    ships: 1,
    writes: "none",
  };
  function commit(lock: string, changes?: object) {
    if (changes)
      writeFileSync(
        join(source, "update-route.json"),
        JSON.stringify({ ...release, ...changes }),
      );
    writeFileSync(join(source, "pnpm-lock.yaml"), lock);
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      lock,
    );
    return git(source, "rev-parse", "HEAD");
  }
  const old = commit("legacy");
  git(dir, "clone", "--no-local", "-q", source, live);
  packageFile(app);
  const prefix = oldName.toUpperCase().replaceAll("-", "_");
  const environment =
    prefix + '_DATA_DIR="data/store ?#1"\nSECRET=private-value';
  writeFileSync(join(live, ".env"), environment);
  mkdirSync(join(source, "scripts"));
  const policyDir = join(source, "apps/api/src/update");
  mkdirSync(policyDir, { recursive: true });
  for (const module of ["input-policy.ts", "input.ts"])
    copyFileSync(
      new URL("./" + module, import.meta.url),
      join(policyDir, module),
    );
  copyFileSync(
    join(scripts, "update-space.mjs"),
    join(source, "scripts/update-space.mjs"),
  );
  const from = commit("baseline", {});
  commit("skipped", {});
  const bridge = commit("bridge", { leave: 2, writes: "state" });
  const target = commit("target", { enter: 2, leave: 2, previous: bridge });
  writeFileSync(
    pnpm,
    [
      "#!/usr/bin/env node",
      'const fs=require("node:fs"), path=require("node:path"), env=process.env',
      'if(process.argv[2]==="store" && process.argv[3]==="path"){console.log(path.join(__dirname,"store"));process.exit(0)}',
      'if(process.argv[2]==="--version"){console.log(fs.existsSync(__filename+".different")?"11.1.0":"11.17.0"); process.exit(0)}',
      'const lock=fs.readFileSync("pnpm-lock.yaml","utf8")',
      'if(fs.existsSync(".env")){',
      'if(!process.argv.includes("--offline") && process.argv[2]!=="build" || env.COREPACK_ENABLE_NETWORK!=="0" || env.npm_config_offline!=="true")process.exit(20)',
      'fs.mkdirSync("apps/api/dist",{recursive:true})',
      'const commit=require("node:child_process").execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()',
      'fs.writeFileSync("apps/api/dist/update-build.json",JSON.stringify({commit}));process.exit(0)}',
      'if(env.TEST_SERVICE_SECRET || !process.argv.includes("--frozen-lockfile") || !process.argv.includes("--package-import-method=copy"))process.exit(21)',
      'const store=path.join(env.XDG_DATA_HOME,"pnpm/store/v11"), files=path.join(store,"files"), input=path.join(files,lock), proof=path.join(env.XDG_CACHE_HOME,"pnpm/lockfile-verified.jsonl")',
      'if(process.argv.includes("--offline")){',
      'if(env.npm_config_offline!=="true"||!fs.existsSync(input)||!fs.existsSync(proof))process.exit(22)',
      'if(lock==="bridge" && fs.existsSync(__filename+".fail")){console.error("Bridge package unavailable");process.exit(23)}',
      "}else{",
      'fs.mkdirSync(files,{recursive:true});fs.writeFileSync(input,lock);fs.writeFileSync(proof,lock);fs.writeFileSync(path.join(store,"index.db"),"index");fs.writeFileSync(path.join(store,"private"),"local")}',
      'fs.mkdirSync("apps/api/node_modules",{recursive:true})',
      "fs.symlinkSync(" +
        JSON.stringify(sqlite) +
        ',"apps/api/node_modules/better-sqlite3")',
    ].join("\n"),
    { mode: 0o700 },
  );
  const exported = offline(source, "export", from, target, kit);
  const { sha256 } = exported;
  assert.match(sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    exported.inputs.map((entry: { commit: string }) => entry.commit),
    [from, bridge, target],
  );
  const store = join(kit, "pnpm/store/v11");
  assert.deepEqual(readdirSync(join(store, "files")).sort(), [
    "baseline",
    "bridge",
    "target",
  ]);
  assert.ok(!existsSync(join(store, "private")));
  assert.throws(() => offline(source, "export", from, target, kit), /EEXIST/);
  assert.throws(() => offline(live, "verify", kit, sha256.slice(1)), /digest/);
  writeFileSync(pnpm + ".different", "1");
  assert.throws(() => offline(live, "verify", kit, sha256), /package manager/);
  rmSync(pnpm + ".different");
  function receive() {
    return offline(live, "import", kit, sha256, cache);
  }
  const link = join(kit, "extra");
  symlinkSync(join(live, ".env"), link);
  assert.throws(receive, /Unsafe offline entry/);
  rmSync(link);
  const input = join(store, "files/bridge");
  writeFileSync(input, "broken");
  assert.throws(receive, /digest/);
  writeFileSync(input, "bridge");
  assert.equal(offline(live, "verify", kit, sha256).verified, true);
  writeFileSync(pnpm + ".fail", "1");
  assert.throws(receive, /Bridge package unavailable/);
  assert.ok(!existsSync(cache));
  assert.equal(git(live, "rev-parse", "@{u}"), old);
  assert.throws(() => git(live, "cat-file", "-e", target));
  rmSync(pnpm + ".fail");
  assert.equal(receive().target, target);
  assert.equal(git(live, "rev-parse", "@{u}"), target);
  assert.equal(git(live, "rev-parse", "HEAD"), old);
  assert.equal(git(live, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(live, ".env"), "utf8"), environment);
  assert.throws(receive, /EEXIST/);
  const older = join(dir, "older");
  const olderKit = offline(source, "export", from, from, older);
  assert.deepEqual(olderKit.inputs, [exported.inputs[0]]);
  assert.throws(
    () => offline(live, "import", older, olderKit.sha256, join(dir, "rewind")),
    /merge-base/,
  );
  assert.equal(git(live, "rev-parse", "@{u}"), target);
  assert.ok(!existsSync(join(dir, "rewind")));
  const bootstrap = join(scripts, "bootstrap-update.mjs");
  const inspect = () =>
    JSON.parse(
      run(live, process.execPath, bootstrap, from, "--inspect-stopped"),
    );
  assert.match(
    run(live, process.execPath, bootstrap, from, "--plan"),
    /unchecked/,
  );
  const data = join(live, "data/store ?#1");
  mkdirSync(join(data, "config"), { recursive: true });
  assert.throws(inspect, /Missing source database/);
  const dbFile = join(data, sourceFixture.database);
  const fixture = new Database(dbFile);
  fixture.exec(sourceFixture.schema);
  fixture.pragma("journal_mode=WAL");
  fixture.close();
  const original = readFileSync(dbFile);
  const listing = readdirSync(data);
  const report = inspect();
  assert.equal(report.from, old);
  assert.equal(report.storage.database, dbFile);
  assert.equal(report.app, app);
  assert.equal(report.name, oldName);
  assert.ok(!JSON.stringify(report).includes("private-value"));
  assert.deepEqual(readFileSync(dbFile), original);
  assert.deepEqual(readdirSync(data), listing);
  const unsupported = new Database(dbFile);
  unsupported.exec(sourceFixture.unsupported);
  unsupported.close();
  const invalid = readFileSync(dbFile);
  const apply = () =>
    run(
      live,
      process.execPath,
      bootstrap,
      from,
      "--apply-stopped",
      "--offline",
    );
  assert.throws(apply, sourceFixture.refusal);
  assert.equal(git(live, "rev-parse", "HEAD"), old);
  assert.deepEqual(readFileSync(dbFile), invalid);
  writeFileSync(dbFile, original);
  if (app === "llm-arena") {
    const path = join(data, "config", "featured-prompts.json");
    const prompts = JSON.stringify([{ battleId: "old", prompt: "example" }]);
    writeFileSync(path, prompts);
    assert.throws(apply, /pre-thread featured/);
    assert.equal(git(live, "rev-parse", "HEAD"), old);
    assert.equal(readFileSync(path, "utf8"), prompts);
    assert.deepEqual(readFileSync(dbFile), original);
    rmSync(path);
  }
  writeFileSync(dbFile + "-wal", "outstanding changes");
  assert.throws(apply, /Unresolved SQLite/);
  assert.equal(git(live, "rev-parse", "HEAD"), old);
  assert.equal(readFileSync(dbFile + "-wal", "utf8"), "outstanding changes");
  rmSync(dbFile + "-wal");
  writeFileSync(join(data, ".update-state.json"), "{}");
  assert.throws(inspect, /Already adopted/);
  rmSync(join(data, ".update-state.json"));
  const database = join(dir, "test.db");
  writeFileSync(database, "fixture");
  writeFileSync(database + "-wal", "fixture WAL");
  const { space } = JSON.parse(
    run(
      live,
      process.execPath,
      join(scripts, "update-space.mjs"),
      JSON.stringify({
        inPlace: true,
        target,
        snapshot: { database, path: join(dir, "backups") },
      }),
    ),
  );
  assert.deepEqual(
    space[0].allocations.map((row: { purpose: string }) => row.purpose),
    ["in-place build", "database backup", "package store"],
  );
  assert.ok(space[0].allocations[1].requiredBytes >= 18);
  assert.equal(git(live, "rev-parse", "HEAD"), old);
  assert.throws(
    () =>
      run(
        live,
        process.execPath,
        bootstrap,
        from,
        "--apply-stopped",
        "--ofline",
      ),
    /Usage/,
  );
  assert.equal(git(live, "rev-parse", "HEAD"), old);
  apply();
  assert.deepEqual(readFileSync(dbFile), original);
  assert.equal(git(live, "rev-parse", "HEAD"), from);
  assert.equal(git(live, "rev-parse", "@{u}"), target);
  assert.equal(readFileSync(join(live, ".env"), "utf8"), environment);
});
