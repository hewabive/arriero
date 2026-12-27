import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  copyFileSync,
  linkSync,
  readlinkSync,
  statSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { startupCheck } from "./startup.js";
import { checkLaunch, guardDataDirectory } from "./managed.js";
import type { Release, ReleaseStep } from "./release.js";

import { releaseHost } from "./release-host.js";
const { app } = releaseHost;
const migration = [
  'import {readFileSync,existsSync,appendFileSync} from "node:fs"',
  'import {randomUUID} from "node:crypto"',
  'const request=JSON.parse(process.argv[2].split("=")[1])',
  'const {release}=JSON.parse(readFileSync(new URL("../update-build.json",import.meta.url)))',
  'const prior=JSON.parse(readFileSync("data/.update-state.json"))',
  "if (prior.commit!==request.from || prior.epoch!==release.enter || prior.storage!==request.storage) process.exit(3)",
  'appendFileSync("data/conversions", request.commit+"\\n")',
  'const bad=existsSync("data/wrong-"+request.commit)',
  'process.send({...request,bootId:randomUUID(),type:"migrated",epoch:release.leave,reader:release.ships,step:bad?99:request.step},()=>process.exit(existsSync("data/exit-"+request.commit)?4:0))',
].join("\n");

const child = [
  'import {readFileSync,writeFileSync,existsSync} from "node:fs"',
  'import {randomUUID} from "node:crypto"',
  'const request = JSON.parse(process.argv[2].split("=")[1])',
  'const proof = JSON.parse(readFileSync("data/.update-state.json"))',
  "const bootId = randomUUID()",
  'writeFileSync("data/.update-state.json",JSON.stringify({...proof,commit:request.commit}))',
  'if (existsSync("data/fail")) writeFileSync("data/marker","changed")',
  'if (existsSync("data/hold")) {',
  '  writeFileSync("data/child",String(process.pid))',
  '  const timer=setInterval(()=>{if(!existsSync("data/hold")) process.exit(1)},20)',
  "  setTimeout(()=>process.exit(2),15000)",
  "} else {",
  '  process.once("message",message=>{',
  '    if (message.bootId!==bootId || message.type!=="committed") process.exit(2)',
  '    writeFileSync("data/admitted",request.commit)',
  '    if (existsSync("data/serve")) {',
  '      process.on("message",({type,token})=>{',
  '        writeFileSync("data/control",type)',
  "        if(!token)return",
  '        if(type==="drain" && existsSync("data/busy"))process.send({type:"busy",token,reason:"test job"})',
  '        else process.send({type:type==="drain"?"drained":"resumed",token})',
  "      })",
  "      setTimeout(()=>process.exit(2),30000)",
  "      return",
  "    }",
  "    process.exit(0)",
  "  })",
  '  process.send({...request,type:"ready",drain:1,bootId,attempt:existsSync("data/fail")?randomUUID():request.attempt})',
  "}",
].join("\n");

function installation(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), app + "-switch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, "home");
  const upstream = join(directory, "upstream");
  const state = join(directory, "state");
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    XDG_STATE_HOME: state,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env,
      stdio: "pipe",
    }).trim();
  git(
    directory,
    "init",
    "--quiet",
    "--initial-branch=main",
    "--template=",
    upstream,
  );
  const release = {
    schema: 1,
    app: app,
    line: "stable",
    enter: 1,
    leave: 1,
    previous: null,
    needs: 1,
    ships: 1,
    writes: "none",
  } as const;
  const write = (root: string, name: string, body: unknown) =>
    writeFileSync(join(root, name), JSON.stringify(body));
  write(upstream, "update-route.json", release);
  write(upstream, "package.json", { type: "module" });
  writeFileSync(
    join(upstream, ".gitignore"),
    `data/\ndist/\n.env\n.${app}-recovery-*/\n.${app}-launcher.json\n`,
  );
  mkdirSync(join(upstream, "scripts"));
  for (const file of [
    app + "-launcher.mjs",
    "release-launcher.mjs",
    "update-space.mjs",
  ])
    copyFileSync(
      new URL("../../../../scripts/" + file, import.meta.url),
      join(upstream, "scripts/" + file),
    );
  git(upstream, "add", ".");
  const commit = () => {
    git(
      upstream,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    return git(upstream, "rev-parse", "HEAD");
  };
  const base = commit();
  git(directory, "clone", "--quiet", upstream, home);
  const data = join(home, "data"),
    config = join(data, "config");
  mkdirSync(config, { recursive: true });
  const db = new Database(join(data, app + ".db"));
  db.exec(
    "CREATE TABLE records(value TEXT);INSERT INTO records VALUES ('initial')",
  );
  db.close();
  writeFileSync(join(data, "marker"), "original");
  startupCheck(data, config, release, base).confirm();
  const build = (root: string, id: string, metadata: Release = release) => {
    mkdirSync(join(root, "apps/api/dist/update"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    write(root, "apps/api/dist/update-build.json", {
      commit: id,
      release: metadata,
    });
    writeFileSync(join(root, "apps/api/dist/update/maintenance.js"), migration);
    write(root, "apps/api/dist/build-info.json", { commit: id });
    writeFileSync(join(root, "apps/api/dist/index.js"), child);
    if (releaseHost.cli) {
      mkdirSync(join(root, "apps/api/dist/sandbox"));
      writeFileSync(
        join(root, "apps/api/dist/sandbox/worker-bootstrap.js"),
        "export {}",
      );
      writeFileSync(
        join(root, "apps/api/dist/cli.js"),
        [
          'import {existsSync,writeFileSync} from "node:fs"',
          'writeFileSync("data/cli",JSON.parse(process.argv[2].split("=")[1]).commit)',
          'if(existsSync("data/hold-cli")){',
          ' setInterval(()=>{ if(!existsSync("data/hold-cli")) process.exit(0) },20)',
          " setTimeout(()=>process.exit(2),15000)",
          "}",
        ].join("\n"),
      );
    }
    writeFileSync(join(root, "apps/api/dist/update/managed.js"), "export {}");
    writeFileSync(join(root, "apps/web/dist/index.html"), "ready");
  };
  build(home, base);
  const node = (cwd: string, ...args: string[]) =>
    execFileSync(process.execPath, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 15000,
    }).trim();
  const local = (...args: string[]) =>
    node(home, "scripts/" + app + "-launcher.mjs", ...args);
  local("check-unmanaged");
  const launcher = local("install");
  const control = dirname(launcher);
  const sha = commit();
  git(home, "fetch", "--quiet");
  const prepared = join(state, app, "updates", control.split("/").at(-1)!, sha);
  mkdirSync(prepared, { recursive: true });
  const root = join(prepared, sha);
  git(directory, "clone", "--quiet", upstream, root);
  build(root, sha);
  const fingerprint = node(root, launcher, "fingerprint");
  write(prepared, "prepared.json", {
    schema: 1,
    app: app,
    arch: process.arch,
    platform: process.platform,
    node: process.version,
    from: base,
    target: sha,
    steps: [{ ...release, commit: sha }],
    builds: [{ commit: sha, fingerprint }],
  });
  const command = (...args: string[]) => node(home, launcher, ...args);
  const limited = (limits: string, ...args: string[]) => {
    const hook = [
      'import fs from "node:fs"',
      'import {syncBuiltinESMExports} from "node:module"',
      "const read=fs.statfsSync",
      "fs.statfsSync=(path, options)=>({...read(path,options), ...(" +
        limits +
        ")})",
      "syncBuiltinESMExports()",
    ].join("\n");
    return spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(hook),
        launcher,
        ...args,
      ],
      { cwd: home, env, encoding: "utf8", timeout: 15000 },
    );
  };
  const chain = (endOnBridge = false) => {
    const steps: ReleaseStep[] = [];
    const add = (metadata: Release) => {
      write(upstream, "update-route.json", metadata);
      git(upstream, "add", "update-route.json");
      const id = commit();
      steps.push({ ...metadata, commit: id });
      return id;
    };
    const first = add({ ...release, leave: 2, ships: 2, writes: "state" });
    const second = add({
      ...release,
      enter: 2,
      leave: 3,
      needs: 2,
      ships: 2,
      previous: first,
      writes: "state",
    });
    const target = endOnBridge
      ? second
      : add({
          ...release,
          enter: 3,
          leave: 3,
          needs: 2,
          ships: 2,
          previous: second,
        });
    git(home, "fetch", "--quiet");
    const dir = join(dirname(prepared), target);
    mkdirSync(dir);
    const builds = steps.map(({ commit: id, ...meta }) => {
      const checkout = join(dir, id);
      git(directory, "clone", "--quiet", upstream, checkout);
      git(checkout, "checkout", "--quiet", "--detach", id);
      build(checkout, id, meta);
      return {
        commit: id,
        fingerprint: node(checkout, launcher, "fingerprint"),
      };
    });
    write(dir, "prepared.json", {
      schema: 1,
      app: app,
      arch: process.arch,
      platform: process.platform,
      node: process.version,
      from: base,
      target,
      steps,
      builds,
    });
    return { first, second, target, dir };
  };
  const refused = (...args: string[]) => {
    const result = spawnSync(process.execPath, [launcher, ...args], {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 78, result.stderr);
    return result.stderr;
  };
  const status = () => JSON.parse(command("status"));
  const interrupt = (checkpoint: string, ...args: string[]) => {
    const hook = [
      'import fs from "node:fs"',
      'import {syncBuiltinESMExports} from "node:module"',
      "const rename = fs.renameSync",
      "const interrupt = key => { if (key === " +
        JSON.stringify(checkpoint) +
        ') process.kill(process.pid,"SIGKILL") }',
      "fs.renameSync = (src,dst) => {",
      '  const key = dst.endsWith("/journal.json")?JSON.parse(fs.readFileSync(src)).record.phase:dst.includes(".' +
        app +
        '-recovery-failed-")?"displaced":dst.endsWith("/data")?"replaced":"receipt"',
      '  interrupt("before:"+key)',
      "  rename(src,dst)",
      '  interrupt("after:"+key)',
      "}",
      "syncBuiltinESMExports()",
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(hook),
        launcher,
        ...args,
      ],
      { cwd: home, env, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(result.signal, "SIGKILL", checkpoint + " " + result.stderr);
  };
  const file = (path: string) => readFileSync(join(data, path), "utf8");
  return {
    base,
    sha,
    data,
    root,
    control,
    launcher,
    env,
    home,
    status,
    local,
    limited,
    interrupt,
    command,
    release,
    chain,
    refused,
    file,
  };
}

test("an ordinary writer prevents a managed takeover and refuses a locked directory", (t) => {
  const directory = mkdtempSync(join(tmpdir(), app + "-writer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const other = join(directory, "other");
  mkdirSync(other);
  guardDataDirectory(directory);
  assert.equal(spawnSync("flock", ["-n", directory, "true"]).status, 1);
  assert.equal(spawnSync("flock", ["-s", "-n", directory, "true"]).status, 0);
  const fd = openSync(other, "r");
  try {
    execFileSync("flock", ["-n", "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
    });
    assert.throws(() => guardDataDirectory(other), /release launcher/);
  } finally {
    closeSync(fd);
  }
});

test("managed drain waits for the current boot, releases on timeout and excludes other writers", async (t) => {
  const {
    data,
    control,
    launcher,
    env,
    home,
    sha,
    file,
    status,
    command,
    refused,
  } = installation(t);
  assert.match(refused("drain"), /confirmed service/);
  assert.match(refused("drain", "0"), /drain/);
  assert.match(refused("resume", "1"), /resume/);
  writeFileSync(join(data, "serve"), "1");
  writeFileSync(join(data, "busy"), "1");
  const proc = spawn(process.execPath, [launcher, "run"], {
    cwd: home,
    env,
    stdio: "ignore",
  });
  const exit = once(proc, "exit");
  try {
    for (let i = 0; i < 200 && !existsSync(join(control, "drain.sock")); i++)
      await wait(30);
    assert.match(refused("drain", "1"), /Still busy: test job/);
    for (let i = 0; i < 100 && file("control") !== "resume"; i++)
      await wait(20);
    assert.equal(file("control"), "resume");
    rmSync(join(data, "busy"));
    const current = status();
    const result = JSON.parse(command("drain", "3"));
    assert.deepEqual(result, {
      attempt: current.attempt,
      bootId: current.bootId,
      result: "drained",
    });
    assert.equal(file("control"), "drain");
    assert.deepEqual(JSON.parse(command("drain")), result);
    assert.match(refused("activate", sha), /lock unavailable/);
    if (releaseHost.cli)
      assert.match(refused("rag", "status"), /lock unavailable/);
    assert.equal(JSON.parse(command("resume")).result, "resumed");
    assert.equal(file("control"), "resume");
    if (releaseHost.cli) command("rag", "status");
    assert.deepEqual(status(), current);
  } finally {
    proc.kill("SIGTERM");
    await exit;
  }
  assert.match(refused("drain"), /ENOENT|ECONNREFUSED/);
});

if (releaseHost.cli) {
  test("CLI readers use the selected code and exclude activation and recovery", async (t) => {
    const { sha, base, home, data, launcher, env, refused, file, command } =
      installation(t);
    const hold = join(data, "hold-cli");
    writeFileSync(hold, "1");
    const proc = spawn(process.execPath, [launcher, "rag", "status"], {
      cwd: home,
      env,
      stdio: "ignore",
    });
    const exit = once(proc, "exit");
    try {
      for (let i = 0; i < 200 && !existsSync(join(data, "cli")); i++)
        await wait(30);
      assert.equal(file("cli"), base);
      assert.match(refused("activate", sha), /lock unavailable/);
    } finally {
      rmSync(hold, { force: true });
      await exit;
    }
    command("activate", sha);
    assert.match(refused("rag", "status"), /CLI is blocked/);
    command("run");
    command("rag", "status");
    assert.equal(file("cli"), sha);
  });
  test("recovery preserves workspace links without sharing backup inodes", (t) => {
    const { sha, command, refused, status, data, control } = installation(t);
    const workspace = "workspaces/snapshots/a/hash";
    const tree = join(data, workspace);
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "a"), "original", { mode: 0o444 });
    linkSync(join(tree, "a"), join(tree, "b"));
    symlinkSync("a", join(tree, "c"));
    writeFileSync(join(data, "fail"), "1");
    command("activate", sha);
    refused("run");
    const { operation, backupId } = status();
    const backup = join(control, "backups", backupId, "data", workspace);
    const id = (root: string, file: string) => statSync(join(root, file)).ino;
    assert.equal(id(backup, "a"), id(backup, "b"));
    assert.notEqual(id(tree, "a"), id(backup, "a"));
    command("restore", operation);
    assert.equal(id(tree, "a"), id(tree, "b"));
    assert.notEqual(id(tree, "a"), id(backup, "a"));
    assert.equal(readlinkSync(join(tree, "c")), "a");
  });
}

test("a complete pinned route resumes between confirmed bridges without intermediate traffic", (t) => {
  const {
    chain,
    command,
    refused,
    interrupt,
    status,
    file,
    control,
    data,
    limited,
  } = installation(t);
  const { first, second, target } = chain();
  const preview = JSON.parse(command("plan", target));
  assert.equal(preview.requiresMigrationApproval, true);
  assert.equal(preview.backups, 3);
  assert.equal(preview.space.length, 1);
  assert.deepEqual(
    preview.space[0].allocations.map(
      (row: { purpose: string; copies: number }) => [row.purpose, row.copies],
    ),
    [
      ["journal", 1],
      ["recovery", 1],
      ["backups", 3],
      ["SQLite check", 1],
    ],
  );
  assert.deepEqual(
    preview.steps.map((s: ReleaseStep) => s.commit),
    [first, second, target],
  );
  assert.equal(status().phase, "ready");
  assert.match(refused("activate", target), /allow-migrations/);
  command("activate", target, "--allow-migrations");
  interrupt("after:between", "run");
  const progress = status();
  assert.equal(progress.phase, "between");
  assert.equal(progress.outcome, null);
  assert.equal(progress.active.commit, first);
  assert.equal(progress.pending.commit, second);
  assert.equal(progress.target, target);
  assert.equal(file("conversions"), first + "\n");
  assert.equal(existsSync(join(data, "admitted")), false);
  const blocked = limited("{bavail:0n}", "run");
  assert.equal(blocked.status, 78);
  assert.match(blocked.stderr, /Insufficient update space/);
  assert.equal(status().phase, "between");
  assert.equal(status().active.commit, first);
  assert.equal(file("conversions"), first + "\n");
  writeFileSync(join(data, "unrelated"), "external edit");
  assert.match(refused("run"), /Data changed between/);
  assert.equal(status().phase, "between");
  assert.equal(status().active.commit, first);
  assert.ok(!existsSync(join(data, "admitted")));
  rmSync(join(data, "unrelated"));
  command("run");
  const done = status();
  assert.equal(done.outcome, "completed");
  assert.equal(done.active.commit, target);
  assert.equal(file("admitted"), target);
  assert.deepEqual(
    done.completed.map((step: ReleaseStep) => step.commit),
    [first, second, target],
  );
  assert.equal(
    new Set(done.completed.map((step: { backupId: string }) => step.backupId))
      .size,
    3,
  );
  const backup = (i: number) =>
    join(control, "backups", done.completed[i].backupId, "data/conversions");
  assert.ok(!existsSync(backup(0)));
  assert.equal(readFileSync(backup(1), "utf8"), first + "\n");
  assert.equal(readFileSync(backup(2), "utf8"), first + "\n" + second + "\n");
  command("run");
  assert.equal(file("conversions"), first + "\n" + second + "\n");
});

test("wrong migration proof blocks the second step, restore keeps the first and approval resumes the suffix", (t) => {
  const { chain, command, refused, status, data, file } = installation(t);
  const { first, second, target } = chain();
  const trigger = join(data, "wrong-" + second);
  writeFileSync(trigger, "1");
  command("activate", target, "--allow-migrations");
  assert.match(refused("run"), /Wrong migration confirmation/);
  const held = status();
  assert.equal(held.phase, "blocked");
  assert.equal(held.active.commit, first);
  const proof = JSON.parse(command("verify-backup", held.operation));
  assert.equal(proof.backupId, held.backupId);
  assert.notEqual(proof.backupId, held.operation);
  assert.equal(proof.commit, first);
  assert.equal(held.pending.commit, second);
  assert.ok(!existsSync(join(data, "admitted")));
  refused("run");
  command("restore", held.operation);
  assert.equal(status().outcome, "restored");
  assert.equal(file("conversions"), first + "\n");
  rmSync(trigger);
  command("activate", target, "--allow-migrations");
  assert.equal(status().pending.commit, second);
  command("run");
  assert.equal(file("admitted"), target);
  assert.equal(file("conversions"), first + "\n" + second + "\n");
});

test("a migration message followed by a nonzero exit never advances the receipt", (t) => {
  const { base, chain, command, refused, status, data, file } = installation(t);
  const { first, target } = chain();
  writeFileSync(join(data, "exit-" + first), "1");
  command("activate", target, "--allow-migrations");
  assert.match(refused("run"), /Migration failed/);
  assert.equal(JSON.parse(file(".update-state.json")).commit, base);
  assert.equal(status().phase, "blocked");
  assert.ok(!existsSync(join(data, "admitted")));
});

test("a crash after a receipt but before the journal cannot repeat a migration", (t) => {
  const { base, chain, command, refused, interrupt, status, data, file } =
    installation(t);
  const { first, target } = chain();
  command("activate", target, "--allow-migrations");
  interrupt("before:between", "run");
  assert.equal(status().phase, "migrating");
  assert.equal(status().active.commit, base);
  assert.equal(JSON.parse(file(".update-state.json")).commit, first);
  assert.match(refused("run"), /Recovery required/);
  assert.equal(file("conversions"), first + "\n");
  command("restore", status().operation);
  assert.ok(!existsSync(join(data, "conversions")));
  assert.equal(JSON.parse(file(".update-state.json")).commit, base);
});

test("a bridge selected as the target also needs a separate serving boot", (t) => {
  const { chain, command, status, file } = installation(t);
  const { first, target } = chain(true);
  command("activate", target, "--allow-migrations");
  command("run");
  const done = status();
  assert.equal(done.outcome, "completed");
  assert.equal(file("admitted"), target);
  assert.ok(done.migrationBoot);
  assert.notEqual(done.migrationBoot, done.bootId);
  command("run");
  assert.equal(file("conversions"), first + "\n" + target + "\n");
});

test("an altered later artifact cancels the whole route before any migration", (t) => {
  const { base, chain, command, data, status, file } = installation(t);
  const { target, second, dir } = chain();
  command("activate", target, "--allow-migrations");
  writeFileSync(
    join(dir, second, "apps/api/dist/update/maintenance.js"),
    "process.exit(0)",
  );
  command("run");
  assert.equal(status().outcome, "cancelled");
  assert.equal(file("admitted"), base);
  assert.ok(!existsSync(join(data, "conversions")));
});

test("only the confirmed release survives restart and the previous installation stays intact", (t) => {
  const {
    base,
    sha,
    data,
    control,
    status,
    command,
    file,
    local,
    home,
    refused,
    launcher,
  } = installation(t);
  assert.throws(() => local("check-unmanaged"), /release launcher/);
  assert.throws(() => guardDataDirectory(data), /release launcher/);
  assert.throws(
    () =>
      checkLaunch({
        installationDir: join(home, "foreign"),
        dataDir: data,
        configDir: join(data, "config"),
        commit: base,
      }),
    /release launcher/,
  );
  const owner = join(data, "." + app + "-launcher.json");
  const binding = readFileSync(owner);
  writeFileSync(owner, JSON.stringify({ control: home }));
  assert.match(refused("activate", sha), /data binding/);
  writeFileSync(owner, binding);
  assert.throws(
    () =>
      checkLaunch({
        dataDir: data,
        configDir: join(data, "config"),
        runtimeDir: join(home, "runtime"),
        installationDir: home,
        commit: base,
      }),
    /release launcher/,
  );
  command("activate", sha);
  assert.equal(status().phase, "queued");
  assert.equal(status().active.commit, base);
  command("run");
  const ready = status();
  assert.equal(ready.phase, "ready");
  assert.equal(ready.active.commit, sha);
  assert.equal(file("admitted"), sha);
  assert.ok(
    existsSync(
      join(control, "backups", ready.operation, "data/" + app + ".db"),
    ),
  );
  assert.ok(existsSync(join(data, "marker")));
  assert.equal(local("install"), launcher);
  command("run");
  assert.notEqual(status().bootId, ready.bootId);
});

test("a replacement with a valid receipt at the same path cannot inherit approval", (t) => {
  const { sha, base, data, command, refused, status, release } =
    installation(t);
  command("activate", sha);
  const config = join(data, "config");
  renameSync(config, join(data, "old-config"));
  mkdirSync(config);
  startupCheck(data, config, release, base).confirm();
  assert.match(refused("run"), /Storage does not match/);
  assert.equal(status().phase, "queued");
  assert.equal(status().active.commit, base);
});

test("planning combines space on the same device and activation rechecks bytes and inodes under lock", (t) => {
  const { sha, command, limited, status, control, data } = installation(t);
  const before = status();
  const preview = JSON.parse(command("plan", sha)).space[0];
  const limit = Math.floor((preview.requiredBytes - 1) / 4096);
  const plan = limited("{bsize:4096n,bavail:" + limit + "n}", "plan", sha);
  assert.equal(plan.status, 78);
  assert.match(plan.stderr, /Insufficient update space.*backups/);
  const [space] = JSON.parse(plan.stdout).space;
  assert.ok(space.requiredBytes > space.availableBytes);
  assert.ok(
    space.allocations.every(
      (row: { requiredBytes: number }) =>
        row.requiredBytes < space.availableBytes,
    ),
  );
  const rejected = limited("{files:1000n,ffree:0n}", "activate", sha);
  assert.equal(rejected.status, 78);
  assert.match(rejected.stderr, /0 inodes/);
  assert.deepEqual(status(), before);
  command("activate", sha);
  const dir = join(control, "backups", status().operation);
  const stopped = limited("{bavail:0n}", "run");
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(status().outcome, "cancelled");
  assert.match(status().error, /Insufficient update space/);
  assert.ok(!existsSync(dir));
  assert.equal(
    readFileSync(join(data, "admitted"), "utf8"),
    before.active.commit,
  );
});

test("loss of the recovery reserve after snapshot prevents the candidate from starting", (t) => {
  const { sha, base, control, command, file, status, limited } =
    installation(t);
  command("activate", sha);
  const copy = join(control, "backups", status().operation, "data");
  const stopped = limited(
    "fs.existsSync(" + JSON.stringify(copy) + ")?{bavail:0n}:{}",
    "run",
  );
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.ok(existsSync(copy));
  assert.equal(status().outcome, "cancelled");
  assert.match(status().error, /Insufficient update space.*recovery/);
  assert.equal(file("admitted"), base);
});

test("a backup failure cancels activation before the candidate can open storage", (t) => {
  const { sha, base, data, command, file, status } = installation(t);
  command("activate", sha);
  symlinkSync("marker", join(data, "link"));
  command("run");
  assert.equal(file("admitted"), base);
  assert.match(status().error, /Unsupported storage/);
  assert.equal(status().pending, null);
});

test("the journal distinguishes interrupted queue, backup, launch and confirmation", (t) => {
  const { sha, base, command, file, status, interrupt, refused } =
    installation(t);
  interrupt("before:queued", "activate", sha);
  assert.equal(status().phase, "ready");
  interrupt("after:queued", "activate", sha);
  interrupt("before:backing-up", "run");
  assert.equal(status().phase, "queued");
  interrupt("after:backing-up", "run");
  command("run");
  assert.equal(file("admitted"), base);
  command("activate", sha);
  interrupt("before:starting", "run");
  assert.equal(status().phase, "backing-up");
  command("run");
  command("activate", sha);
  interrupt("after:starting", "run");
  assert.match(refused("run"), /Recovery required/);
  command("restore", status().operation);
  command("activate", sha);
  interrupt("before:ready", "run");
  assert.equal(status().phase, "starting");
  assert.equal(file("admitted"), base);
  command("restore", status().operation);
  command("activate", sha);
  interrupt("after:ready", "run");
  assert.equal(status().active.commit, sha);
  command("run");
  assert.equal(file("admitted"), sha);
});

test("restore resumes across interruption of staging, both renames and the final journal write", (t) => {
  const { sha, command, data, file, status, interrupt, refused } =
    installation(t);
  writeFileSync(join(data, "fail"), "1");
  command("activate", sha);
  interrupt("before:blocked", "run");
  assert.equal(status().phase, "starting");
  interrupt("after:restoring", "restore", status().operation);
  interrupt("before:displaced", "restore", status().operation);
  interrupt("after:displaced", "restore", status().operation);
  assert.ok(!existsSync(data));
  refused("run");
  interrupt("before:replaced", "restore", status().operation);
  interrupt("after:replaced", "restore", status().operation);
  assert.equal(file("marker"), "original");
  interrupt("before:ready", "restore", status().operation);
  command("restore", status().operation);
  assert.equal(status().phase, "ready");
  assert.equal(
    readFileSync(join(status().failedData, "marker"), "utf8"),
    "changed",
  );
  assert.throws(() => guardDataDirectory(data), /release launcher/);
});

test("a changed artifact never starts and a damaged journal never selects a default", (t) => {
  const { sha, base, control, root, command, refused, file, status } =
    installation(t);
  command("activate", sha);
  writeFileSync(join(root, "apps/web/dist/index.html"), "tampered");
  command("run");
  assert.equal(file("admitted"), base);
  assert.match(status().error, /content changed/);
  writeFileSync(join(control, "journal.json"), "{}");
  refused("run");
  refused("activate", sha);
});

test("wrong boot proof blocks retry and restoration needs the original backup and operation", (t) => {
  const {
    home,
    base,
    sha,
    data,
    command,
    refused,
    status,
    file,
    control,
    interrupt,
    limited,
  } = installation(t);
  writeFileSync(join(home, ".env"), "FIXTURE=1");
  writeFileSync(join(data, "fail"), "1");
  command("activate", sha);
  refused("run");
  const blocked = status();
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.active.commit, base);
  assert.equal(file("marker"), "changed");
  refused("run");
  refused("restore", "unrelated");
  refused("verify-backup", "unrelated");
  assert.deepEqual(JSON.parse(command("verify-backup", blocked.operation)), {
    operation: blocked.operation,
    backupId: blocked.operation,
    commit: base,
    verified: true,
  });
  assert.deepEqual(status(), blocked);
  const low = limited("{bavail:0n}", "restore", blocked.operation);
  assert.equal(low.status, 78);
  assert.match(low.stderr, /Insufficient update space.*recovery/);
  assert.deepEqual(status(), blocked);
  assert.equal(file("marker"), "changed");
  const saved = join(control, "backups", blocked.operation, "environment");
  writeFileSync(saved, "changed");
  refused("verify-backup", blocked.operation);
  writeFileSync(saved, "FIXTURE=1");
  const marker = join(control, "backups", blocked.operation, "data/marker");
  writeFileSync(marker, "corrupt");
  refused("verify-backup", blocked.operation);
  refused("restore", blocked.operation);
  assert.equal(file("marker"), "changed");
  writeFileSync(marker, "original");
  interrupt("before:restoring", "restore", blocked.operation);
  assert.equal(status().phase, "blocked");
  command("restore", blocked.operation);
  assert.equal(file("marker"), "original");
  assert.equal(
    readFileSync(join(status().failedData, "marker"), "utf8"),
    "changed",
  );
  rmSync(join(data, "fail"));
  command("run");
  assert.equal(file("admitted"), base);
});

test("a surviving child keeps the lock after launcher death and an interrupted boot requires recovery", async (t) => {
  const { home, launcher, env, sha, data, command, refused, status } =
    installation(t);
  writeFileSync(join(data, "hold"), "1");
  command("activate", sha);
  const proc = spawn(process.execPath, [launcher, "run"], {
    cwd: home,
    env,
    stdio: "ignore",
  });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null)
      proc.kill("SIGKILL");
  });
  const exit = once(proc, "exit");
  for (let i = 0; i < 300 && !existsSync(join(data, "child")); i++)
    await wait(30);
  assert.ok(existsSync(join(data, "child")));
  assert.match(refused("run"), /lock unavailable/);
  proc.kill("SIGKILL");
  await exit;
  assert.match(refused("run"), /lock unavailable/);
  rmSync(join(data, "hold"));
  for (let i = 0; i < 50; i++) {
    if (refused("run").includes("Recovery required")) break;
    await wait(30);
  }
  assert.equal(status().phase, "starting");
  command("restore", status().operation);
  assert.equal(status().phase, "ready");
});
