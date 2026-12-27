import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { releaseHost } from "./release-host.js";
import { prepareUpdate } from "./prepare.js";

const { app } = releaseHost;

function fixture(t: TestContext, missingLock = false) {
  const dir = mkdtempSync(join(tmpdir(), "prepare-"));
  const root = join(dir, "live");
  const upstream = join(dir, "upstream");
  const state = join(dir, "state");
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env = {
    ...previous,
    XDG_STATE_HOME: state,
    XDG_DATA_HOME: join(dir, "cache"),
    XDG_CACHE_HOME: join(dir, "proofs"),
    PATH: dir + ":" + previous.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    TEST_SERVICE_SECRET: "secret",
  };
  function git(cwd: string, ...args: string[]) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  }
  git(dir, "init", "--quiet", "--initial-branch=main", "--template=", upstream);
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
  function commit(changes: object) {
    writeFileSync(
      join(upstream, "update-route.json"),
      JSON.stringify({ ...release, ...changes }),
    );
    git(upstream, "add", ".");
    git(
      upstream,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git(upstream, "rev-parse", "HEAD");
  }
  writeFileSync(
    join(upstream, ".gitignore"),
    "node_modules/\ndist/\n.env\ndata/\nruntime/\nplugins/\n",
  );
  writeFileSync(
    join(upstream, "package.json"),
    JSON.stringify({ name: app, packageManager: "pnpm@11.17.0" }),
  );
  writeFileSync(join(upstream, "pnpm-lock.yaml"), "lock\n");
  writeFileSync(join(upstream, "pnpm-workspace.yaml"), "packages: []\n");
  const from = commit({});
  git(dir, "clone", "--quiet", upstream, root);
  if (missingLock) rmSync(join(upstream, "pnpm-lock.yaml"));
  const bridge = commit({ leave: 2, writes: "state" });
  const target = commit({ enter: 2, leave: 2, previous: bridge });
  git(root, "fetch", "--quiet");
  mkdirSync(join(root, "apps/api/dist"), { recursive: true });
  writeFileSync(
    join(root, "apps/api/dist/update-build.json"),
    JSON.stringify({ commit: from, release }),
  );
  const markers = [
    ".env",
    "data/" + app + ".db",
    releaseHost.cli
      ? "plugins/test/draft"
      : "runtime/help-publishers/test/draft",
    "apps/api/dist/index.js",
    "node_modules/local",
  ];
  for (const path of markers) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "operator data");
  }
  const modules = fileURLToPath(new URL("../../node_modules", import.meta.url));
  writeFileSync(
    join(dir, "pnpm"),
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs")',
      'if (process.env.TEST_SERVICE_SECRET || process.env.ARRIERO_DATA_DIR || process.env.RAG_MANAGER_DATA_DIR || fs.existsSync(".env") || fs.existsSync("data")) process.exit(10)',
      "const action = process.argv[2]",
      'if (action === "--version") {console.log("11.17.0");process.exit(0)}',
      'const release = JSON.parse(fs.readFileSync("update-route.json"))',
      'if (action === "install") {if (process.env.XDG_CACHE_HOME !== require("node:path").join(__dirname, "proofs") || !["--offline","--fetch-retries=0","--frozen-lockfile","--package-import-method=copy"].every(flag=>process.argv.includes(flag))) process.exit(11);process.exit(0)}',
      'if (action !== "build") process.exit(12)',
      'if (release.enter === 2 && fs.existsSync(__filename+".fail")) process.exit(73)',
      'const commit=require("node:child_process").execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()',
      'fs.mkdirSync("apps/api/dist/update",{recursive:true})',
      'fs.mkdirSync("apps/api/dist/sandbox",{recursive:true})',
      'const omitted=fs.existsSync(__filename+".omit")?fs.readFileSync(__filename+".omit","utf8"):""',
      'for(const name of ["update/managed.js","update/maintenance.js","cli.js","sandbox/worker-bootstrap.js"])if(name!==omitted)fs.writeFileSync("apps/api/dist/"+name,"export {}")',
      'fs.mkdirSync("apps/web/dist",{recursive:true})',
      'fs.mkdirSync("apps/api/node_modules")',
      `for(const dep of ["better-sqlite3","@${app}"])fs.symlinkSync(` +
        JSON.stringify(modules) +
        '+"/"+dep,"apps/api/node_modules/"+dep)',
      'fs.writeFileSync("apps/api/dist/index.js","throw Error(\\"Do not start the server\\")")',
      'fs.writeFileSync("apps/web/dist/index.html","ok")',
      'fs.writeFileSync("apps/api/dist/update-build.json",JSON.stringify({commit,release}))',
      'fs.writeFileSync("apps/api/dist/build-info.json",JSON.stringify({commit}))',
    ].join("\n"),
    { mode: 0o700 },
  );
  const controller = new AbortController();
  const options = {
    root,
    from,
    target,
    offline: true,
    signal: controller.signal,
    progress() {},
  };
  function unchanged() {
    assert.equal(git(root, "rev-parse", "HEAD"), from);
    assert.equal(git(root, "status", "--porcelain"), "");
    for (const path of markers)
      assert.equal(readFileSync(join(root, path), "utf8"), "operator data");
  }
  function empty() {
    if (existsSync(state))
      assert.equal(
        readdirSync(state, { recursive: true, encoding: "utf8" }).some((path) =>
          path.includes(target),
        ),
        false,
      );
  }
  return {
    dir,
    root,
    options,
    from,
    bridge,
    target,
    controller,
    unchanged,
    empty,
  };
}

test("preparation builds the complete pinned route offline and never starts the API", async (t) => {
  const { options, bridge, target, unchanged } = fixture(t);
  const directory = await prepareUpdate(options);
  const receipt = JSON.parse(
    readFileSync(join(directory, "prepared.json"), "utf8"),
  );
  assert.deepEqual(
    receipt.builds.map((build: { commit: string }) => build.commit),
    [bridge, target],
  );
  assert.equal(receipt.space.length, 1);
  assert.deepEqual(
    receipt.space[0].allocations.map((row: { purpose: string }) => row.purpose),
    ["staged releases"],
  );
  assert.ok(receipt.space[0].requiredBytes > 0);
  assert.equal(existsSync(join(directory, "home")), false);
  await assert.rejects(prepareUpdate(options), /EEXIST/);
  assert.ok(existsSync(join(directory, "prepared.json")));
  unchanged();
});

test("preparation rejects an unapproved target and cleans up after a later build fails or is canceled", async (t) => {
  const { dir, options, bridge, target, controller, unchanged, empty } =
    fixture(t);
  await assert.rejects(
    prepareUpdate({ ...options, target: bridge }),
    /upstream/,
  );
  empty();
  writeFileSync(join(dir, "pnpm.fail"), "fail");
  await assert.rejects(prepareUpdate(options), /failed \(73\)/);
  empty();
  await assert.rejects(
    prepareUpdate({
      ...options,
      progress(phase, step) {
        if (phase === "install" && step === target) controller.abort();
      },
    }),
    /aborted/,
  );
  empty();
  unchanged();
});

test("incomplete builds fail preparation before a route is approved", async (t) => {
  const { dir, options, empty, unchanged } = fixture(t);
  for (const file of [
    "update/maintenance.js",
    ...(releaseHost.cli ? ["cli.js", "sandbox/worker-bootstrap.js"] : []),
  ]) {
    writeFileSync(join(dir, "pnpm.omit"), file);
    await assert.rejects(prepareUpdate(options), (error: Error) =>
      error.message.includes("apps/api/dist/" + file),
    );
    empty();
    unchanged();
  }
});

test("the package store is checked on its own filesystem and only charged for online installs", (t) => {
  const { dir, root, target, bridge, unchanged } = fixture(t);
  const store = join(dir, "store");
  mkdirSync(store);
  const tool = fileURLToPath(
    new URL("../../../../scripts/update-space.mjs", import.meta.url),
  );
  const hook = [
    'import fs from "node:fs"',
    'import {syncBuiltinESMExports} from "node:module"',
    "const stat=fs.lstatSync, space=fs.statfsSync",
    "const store=" + JSON.stringify(store),
    "fs.lstatSync=(path,options)=>{const row=stat(path,options);if(path===store&&options?.bigint)row.dev=900001n;return row}",
    "fs.statfsSync=(path,options)=>({...space(path,options),files:0n,ffree:0n,...(path===store?{bavail:0n}:{})})",
    "syncBuiltinESMExports()",
  ].join("\n");
  function plan(offline: boolean) {
    return JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          "data:text/javascript," + encodeURIComponent(hook),
          tool,
          JSON.stringify({
            root,
            store,
            offline,
            commits: [bridge, target],
            directory: join(dir, "new"),
          }),
        ],
        { cwd: root, encoding: "utf8", stdio: "pipe" },
      ),
    );
  }
  assert.throws(
    () => plan(false),
    /Insufficient update space for package store/,
  );
  const { space } = plan(true);
  assert.equal(space.length, 1);
  assert.equal(space[0].availableInodes, null);
  assert.ok(!existsSync(join(dir, "new")));
  unchanged();
});

test("a managed build budgets every backup before creating the first checkout", async (t) => {
  const { options, dir, unchanged, empty } = fixture(t);
  let started = false;
  await assert.rejects(
    prepareUpdate({
      ...options,
      maintenance: [
        {
          purpose: "backups",
          path: dir,
          bytes: 2 ** 50,
          entries: 1,
          copies: 1,
        },
      ],
      progress() {
        started = true;
      },
    }),
    /Insufficient update space.*staged releases.*backups/,
  );
  assert.equal(started, false);
  empty();
  unchanged();
});

test("a missing lockfile blocks the whole route before installation", async (t) => {
  const { options, unchanged, empty } = fixture(t, true);
  let installed = false;
  await assert.rejects(
    prepareUpdate({
      ...options,
      progress(phase) {
        if (phase === "install") installed = true;
      },
    }),
    /pnpm-lock/,
  );
  assert.equal(installed, false);
  unchanged();
  empty();
});

test("redirected staging and package stores cannot write into the active tree", async (t) => {
  const { dir, root, options, unchanged } = fixture(t);
  const link = join(dir, "alias");
  symlinkSync(root, link, "dir");
  for (const variable of [
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ]) {
    const before = process.env[variable];
    process.env[variable] = link;
    await assert.rejects(prepareUpdate(options), /redirected/);
    process.env[variable] = before!;
  }
  unchanged();
});
