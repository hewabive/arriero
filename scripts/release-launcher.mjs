import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request as requestHttp } from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseEnv } from "node:util";
import {
  maintenanceCosts,
  maintenanceSpace,
  requireSpace,
} from "./update-space.mjs";

const kernel = fileURLToPath(import.meta.url);
const spaceModule = fileURLToPath(
  new URL("./update-space.mjs", import.meta.url),
);
export async function runLauncher(host) {
  const { app, prefix } = host;
  const script = fileURLToPath(host.url);
  const installationVariable = prefix + "INSTALLATION_DIR";
  const flag = "--" + app + "-launch=";
  const dbName = app + ".db";
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const commitId = (value) =>
    typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
  const digest = (value) =>
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const uuid = (value) =>
    typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      value,
    );
  const inside = (root, path) =>
    root === sep || path === root || path.startsWith(root + sep);
  const present = (path) => !!lstatSync(path, { throwIfNoEntry: false });
  const marker = (home) => join(home, "." + app + "-launcher.json");

  function requireState(valid, message) {
    if (!valid) throw new Error(message);
  }

  function regular(path) {
    const stat = lstatSync(path);
    requireState(
      stat.isFile() && stat.size > 0 && realpathSync(path) === path,
      "Missing or redirected file " + path,
    );
    return stat;
  }

  function read(path) {
    requireState(regular(path).size <= 65536, "Oversized metadata " + path);
    return JSON.parse(readFileSync(path, "utf8"));
  }

  function sync(path) {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  function write(path, value) {
    const temp = path + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(value) + "\n", {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(temp, path);
    sync(dirname(path));
  }

  function treeHash(root, entries, backup = false, flush = false) {
    const hash = createHash("sha256");
    const hardlinks = new Map();
    const buffer = Buffer.allocUnsafe(256 * 1024);
    function visit(name) {
      const path = join(root, name);
      const stat = lstatSync(path);
      hash.update(JSON.stringify([name, stat.mode]));
      if (stat.isDirectory()) {
        for (const child of readdirSync(path).sort()) visit(join(name, child));
      } else if (stat.isFile()) {
        if (backup && host.preserveLinks && stat.nlink > 1) {
          const inode = stat.dev + "/" + stat.ino;
          if (hardlinks.has(inode)) {
            hash.update(JSON.stringify(["link", hardlinks.get(inode)]));
            return;
          }
          hardlinks.set(inode, name);
        }
        hash.update(JSON.stringify([stat.size]));
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          let size;
          while ((size = readSync(fd, buffer, 0, buffer.length, null)) > 0)
            hash.update(buffer.subarray(0, size));
        } finally {
          closeSync(fd);
        }
      } else if (
        stat.isSymbolicLink() &&
        (!backup ||
          (host.linkDirectory && name.startsWith(host.linkDirectory + sep)))
      ) {
        hash.update(JSON.stringify(readlinkSync(path)));
        return;
      } else throw new Error("Unsupported storage entry " + path);
      if (flush) sync(path);
    }
    for (const name of entries) visit(name);
    return hash.digest("hex");
  }

  function fingerprint(root) {
    const release = read(join(root, "update-route.json"));
    for (const entry of [
      "index.js",
      "update/managed.js",
      ...(migration({ release }) ? ["update/maintenance.js"] : []),
      ...(host.cli ? ["cli.js"] : []),
      ...(host.worker ? [host.worker] : []),
    ])
      regular(join(root, "apps/api/dist", entry));
    regular(join(root, "apps/web/dist/index.html"));
    const paths = [
      "apps/api/dist",
      "apps/web/dist",
      "apps/api/node_modules",
      "node_modules",
      "packages/core/dist",
      ...host.extraAssets,
      "config",
      "scripts",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "update-route.json",
    ];
    return treeHash(
      root,
      paths.filter((path) => existsSync(join(root, path))),
    );
  }

  function git(root, ...args) {
    return execFileSync(
      "git",
      ["--no-optional-locks", "--no-replace-objects", ...args],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15000,
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    ).trim();
  }

  function locations(home) {
    const envFile = join(home, ".env");
    const env = {
      ...(process.env[prefix + "LOAD_ENV_FILE"] !== "0" && existsSync(envFile)
        ? parseEnv(readFileSync(envFile, "utf8"))
        : {}),
      ...process.env,
    };
    const path = (name, fallback) =>
      resolve(
        home,
        (env[prefix + name] ??
          (host.legacyPrefix && env[host.legacyPrefix + name])) ||
          fallback,
      );
    const base = path("HOME", home);
    const dataDir = path("DATA_DIR", join(base, "data"));
    const configDir = path("CONFIG_DIR", join(dataDir, "config"));
    const auxiliary = host.auxiliary
      ? path(host.auxiliary.toUpperCase() + "_DIR", join(base, host.auxiliary))
      : null;
    requireState(
      configDir !== dataDir &&
        inside(dataDir, configDir) &&
        !inside(dataDir, home) &&
        (!auxiliary || !inside(dataDir, auxiliary)),
      "Managed activation needs configuration under the data directory and external assets outside it",
    );
    return {
      installationDir: home,
      dataDir,
      configDir,
      ...(auxiliary ? { [host.auxiliary + "Dir"]: auxiliary } : {}),
    };
  }

  function context(home, state) {
    const key = sha(home).slice(0, 24);
    const control = join(state, app, "launchers", key);
    const updates = join(state, app, "updates", key);
    const paths = locations(home);
    requireState(
      isAbsolute(state) &&
        realpathSync(home) === home &&
        !inside(home, state) &&
        !inside(paths.dataDir, control) &&
        !inside(paths.dataDir, updates) &&
        !inside(control, paths.dataDir) &&
        !inside(updates, paths.dataDir),
      "Unsafe launcher paths",
    );
    return {
      state,
      home,
      control,
      updates,
      paths,
      journal: join(control, "journal.json"),
    };
  }

  function lock(directory, shared = false) {
    requireState(
      realpathSync(directory) === directory,
      "Refusing a redirected directory",
    );
    const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      execFileSync(
        "flock",
        [shared ? "--shared" : "--exclusive", "--nonblock", "3"],
        {
          stdio: ["ignore", "ignore", "pipe", fd],
        },
      );
    } catch (error) {
      closeSync(fd);
      throw new Error("Launcher lock unavailable for " + directory, {
        cause: error,
      });
    }
    return fd;
  }

  const level = (value) => Number.isSafeInteger(value) && value > 0;
  const migration = ({ release }) =>
    release.enter !== release.leave || release.writes === "state";

  function selection(value) {
    const r = value?.release;
    return (
      r &&
      commitId(value.commit) &&
      commitId(value.target) &&
      digest(value.fingerprint) &&
      r.schema === 1 &&
      r.app === app &&
      r.line === "stable" &&
      Object.keys(r).length === 9 &&
      level(r.enter) &&
      level(r.leave) &&
      (r.leave === r.enter || r.leave === r.enter + 1) &&
      (r.enter === 1 ? r.previous === null : commitId(r.previous)) &&
      level(r.needs) &&
      level(r.ships) &&
      r.needs <= r.ships &&
      ["none", "state"].includes(r.writes)
    );
  }

  function follows(active, next) {
    const here = active.release;
    const step = next.release;
    return (
      next.commit !== active.commit &&
      step.enter === here.leave &&
      step.previous ===
        (here.enter === here.leave ? here.previous : active.commit) &&
      step.needs <= here.ships &&
      step.ships >= here.ships
    );
  }

  function validate(ctx, record) {
    requireState(
      record.schema === 2 &&
        record.home === ctx.home &&
        record.app === app &&
        isDeepStrictEqual(record.paths, ctx.paths) &&
        Number.isSafeInteger(record.generation) &&
        record.generation > 0 &&
        commitId(record.base) &&
        typeof record.storage === "string" &&
        /^\d+\/\d+(:\d+\/\d+){2}$/.test(record.storage) &&
        selection(record.active) &&
        (record.bootId === null || uuid(record.bootId)) &&
        [
          "ready",
          "queued",
          "between",
          "backing-up",
          "migrating",
          "starting",
          "blocked",
          "restoring",
        ].includes(record.phase),
      "Invalid launcher journal or changed installation paths",
    );
    if (record.phase === "ready")
      requireState(record.pending === null, "Unexpected pending release");
    else {
      requireState(
        selection(record.pending) &&
          follows(record.active, record.pending) &&
          uuid(record.operation) &&
          Array.isArray(record.route) &&
          record.route.length <= 32 &&
          Number.isInteger(record.step) &&
          record.step >= 0 &&
          record.step === record.completed?.length &&
          isDeepStrictEqual(record.pending, record.route[record.step]) &&
          record.route.at(-1)?.commit === record.target &&
          record.route.every(
            (item, i) =>
              selection(item) &&
              item.target === record.target &&
              (i === 0 || follows(record.route[i - 1], item)) &&
              (i === record.route.length - 1 ||
                item.release.leave > item.release.enter),
          ) &&
          (record.step === 0 ||
            (digest(record.checkpoint) &&
              isDeepStrictEqual(
                record.active,
                record.route[record.step - 1],
              ))) &&
          (record.step === 0
            ? record.phase !== "between"
            : record.phase !== "queued"),
        "Invalid pending operation",
      );
    }
    if (
      ["migrating", "starting", "blocked", "restoring"].includes(record.phase)
    )
      requireState(
        digest(record.backup) && uuid(record.attempt) && uuid(record.backupId),
        "Missing activation evidence",
      );
    if (record.phase === "restoring")
      requireState(
        uuid(record.recovery) && digest(record.restoredHash),
        "Missing recovery evidence",
      );
    return record;
  }

  function load(ctx) {
    const { record, checksum } = read(ctx.journal);
    requireState(
      sha(JSON.stringify(record)) === checksum,
      "Damaged launcher journal",
    );
    return validate(ctx, record);
  }

  function save(ctx, record, patch) {
    const next = validate(ctx, {
      ...record,
      ...patch,
      generation: record.generation + 1,
      updatedAt: new Date().toISOString(),
    });
    write(ctx.journal, { record: next, checksum: sha(JSON.stringify(next)) });
    return next;
  }

  function verifyRelease(ctx, base, release) {
    const { commit } = release;
    requireState(selection(release), "Invalid release selection");
    const root =
      commit === base ? ctx.home : join(ctx.updates, release.target, commit);
    requireState(
      realpathSync(root) === root &&
        git(root, "rev-parse", "--show-toplevel") === root &&
        git(root, "rev-parse", "HEAD") === commit &&
        !git(root, "status", "--porcelain"),
      "Changed checkout for " + commit,
    );
    const route = read(join(root, "update-route.json"));
    const build = read(join(root, "apps/api/dist/update-build.json"));
    const info = host.buildInfo
      ? read(join(root, "apps/api/dist/build-info.json"))
      : build;
    requireState(
      isDeepStrictEqual(route, release.release) &&
        isDeepStrictEqual(
          route,
          JSON.parse(git(root, "show", "HEAD:update-route.json")),
        ) &&
        isDeepStrictEqual(route, build.release) &&
        build.commit === commit &&
        info.commit === commit,
      "Inconsistent release metadata",
    );
    requireState(
      fingerprint(root) === release.fingerprint,
      "Release content changed after preparation",
    );
    return root;
  }

  function approvedRoute(ctx, record, target) {
    requireState(
      commitId(target) && target !== record.active.commit,
      "Expected a new full commit",
    );
    const prepared = read(join(ctx.updates, target, "prepared.json"));
    const { steps, builds } = prepared;
    requireState(
      prepared.schema === 1 &&
        prepared.app === app &&
        commitId(prepared.from) &&
        prepared.target === target &&
        prepared.node === process.version &&
        prepared.arch === process.arch &&
        prepared.platform === process.platform &&
        Array.isArray(steps) &&
        steps.length > 0 &&
        steps.length <= 32 &&
        Array.isArray(builds) &&
        builds.length === steps.length &&
        steps.at(-1)?.commit === target,
      "Expected a complete prepared route from the active release",
    );
    let prior = record.active;
    let offset = 0;
    if (prepared.from !== prior.commit) {
      const i = steps.findIndex((step) => step?.commit === prior.commit);
      requireState(
        prior.target === target &&
          i >= 0 &&
          i < steps.length - 1 &&
          isDeepStrictEqual(steps[i], {
            ...prior.release,
            commit: prior.commit,
          }) &&
          builds[i]?.commit === prior.commit &&
          builds[i].fingerprint === prior.fingerprint,
        "Prepared route starts from another release",
      );
      offset = i + 1;
    }
    return steps.slice(offset).map(({ commit, ...release }, position) => {
      const index = offset + position;
      const build = builds[index];
      const next = { commit, target, release, fingerprint: build?.fingerprint };
      requireState(
        selection(next) &&
          build.commit === commit &&
          follows(prior, next) &&
          (index === steps.length - 1 || release.leave > release.enter),
        "Incompatible prepared step " + commit,
      );
      git(ctx.home, "merge-base", "--is-ancestor", prior.commit, commit);
      verifyRelease(ctx, record.base, next);
      prior = next;
      return next;
    });
  }

  function identity(path) {
    requireState(realpathSync(path) === path, "Refusing redirected storage");
    const { dev, ino } = statSync(path, { bigint: true });
    return String(dev) + "/" + String(ino);
  }

  function receipt(ctx, selected, expected) {
    const { dataDir, configDir } = ctx.paths;
    const proof = read(join(dataDir, ".update-state.json"));
    const storage = [dataDir, configDir, join(dataDir, dbName)]
      .map(identity)
      .join(":");
    requireState(
      proof.schema === 1 &&
        proof.app === app &&
        proof.line === "stable" &&
        proof.epoch === selected.release.leave &&
        proof.reader === selected.release.ships &&
        proof.commit === selected.commit &&
        proof.storage === storage &&
        (expected === undefined || storage === expected),
      "Storage does not match the confirmed release",
    );
    return storage;
  }

  function environmentHash(ctx) {
    return fileHash(join(ctx.home, ".env"));
  }

  function fileHash(path) {
    if (!present(path)) return null;
    requireState(
      realpathSync(path) === path && lstatSync(path).isFile(),
      "Unsafe environment file",
    );
    return sha(readFileSync(path));
  }

  function copyData(source, destination) {
    requireState(!present(destination), "Backup destination already exists");
    if (host.preserveLinks) {
      execFileSync(
        "cp",
        [
          "--archive",
          "--reflink=auto",
          "--no-target-directory",
          "--",
          source,
          destination,
        ],
        { stdio: "pipe" },
      );
    } else
      cpSync(source, destination, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
  }
  function snapshot(ctx, record) {
    const data = ctx.paths.dataDir;
    const dir = join(ctx.control, "backups", record.backupId);
    const backup = join(dir, "data");
    requireState(
      environmentHash(ctx) === record.environment,
      "Environment changed after approval",
    );
    mkdirSync(dir, { mode: 0o700 });
    if (record.environment !== null) {
      copyFileSync(
        join(ctx.home, ".env"),
        join(dir, "environment"),
        constants.COPYFILE_EXCL,
      );
      sync(join(dir, "environment"));
      requireState(
        sha(readFileSync(join(dir, "environment"))) === record.environment,
        "Environment backup mismatch",
      );
    }
    const before = treeHash(data, ["."], true);
    requireState(
      record.step === 0 || record.checkpoint === before,
      "Data changed between migration steps",
    );
    copyData(data, backup);
    requireState(
      treeHash(backup, ["."], true, true) === before &&
        treeHash(data, ["."], true) === before,
      "Backup verification failed or a writer is still active",
    );
    const probe = join(dir, "database-check.db");
    copyFileSync(join(backup, dbName), probe, constants.COPYFILE_EXCL);
    const wal = join(backup, dbName + "-wal");
    if (existsSync(wal))
      copyFileSync(wal, probe + "-wal", constants.COPYFILE_EXCL);
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import {DatabaseSync} from "node:sqlite"; const db=new DatabaseSync(process.argv[1],{readOnly:true}); const rows=db.prepare("PRAGMA quick_check").all(); db.close(); if(rows.length!==1||rows[0].quick_check!=="ok") process.exit(1);',
        probe,
      ],
      { stdio: "pipe", timeout: 120000 },
    );
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(probe + suffix, { force: true });
    sync(dir);
    sync(dirname(dir));
    return before;
  }

  function verifiedBackup(ctx, record) {
    const backup = join(ctx.control, "backups", record.backupId, "data");
    requireState(
      realpathSync(backup) === backup &&
        treeHash(backup, ["."], true) === record.backup,
      "Invalid data backup",
    );
    return backup;
  }

  function restore(ctx, record) {
    const { dataDir, configDir } = ctx.paths;
    const backup = verifiedBackup(ctx, record);
    requireState(
      environmentHash(ctx) === record.environment,
      "Verify the environment against the saved copy before restoring data",
    );
    verifyRelease(ctx, record.base, record.active);
    const old = join(
      dirname(dataDir),
      "." + app + "-recovery-failed-" + record.operation,
    );
    const recovery =
      record.phase === "restoring" ? record.recovery : randomUUID();
    const staged = join(
      dirname(dataDir),
      "." + app + "-recovery-restore-" + recovery,
    );
    if (record.phase !== "restoring") {
      requireState(
        !present(old) && !present(staged),
        "Recovery paths already in use",
      );
      requireSpace(maintenanceSpace(ctx, host, 0, backup));
      copyData(backup, staged);
      requireState(
        treeHash(staged, ["."], true) === record.backup,
        "Restored data mismatch",
      );
      const file = join(staged, ".update-state.json");
      const proof = read(file);
      requireState(
        proof.commit === record.active.commit &&
          proof.storage === record.storage,
        "Backup has the wrong release",
      );
      const storage = [
        staged,
        staged + configDir.slice(dataDir.length),
        join(staged, dbName),
      ]
        .map(identity)
        .join(":");
      write(file, { ...proof, storage });
      const restoredHash = treeHash(staged, ["."], true, true);
      sync(dirname(dataDir));
      record = save(ctx, record, {
        phase: "restoring",
        recovery,
        restoredHash,
      });
    }
    if (!present(old)) {
      requireState(
        identity(dataDir) === record.storage.split(":")[0] &&
          treeHash(staged, ["."], true) === record.restoredHash,
        "Ambiguous recovery state",
      );
      renameSync(dataDir, old);
      sync(dirname(dataDir));
    }
    requireState(
      identity(old) === record.storage.split(":")[0] &&
        lstatSync(old).isDirectory(),
      "Missing displaced data directory",
    );
    if (!present(dataDir)) {
      requireState(
        realpathSync(staged) === staged &&
          treeHash(staged, ["."], true) === record.restoredHash,
        "Invalid recovery copy",
      );
      renameSync(staged, dataDir);
      sync(dirname(dataDir));
    }
    requireState(
      !present(staged) &&
        realpathSync(dataDir) === dataDir &&
        treeHash(dataDir, ["."], true) === record.restoredHash,
      "Verify recovery directories",
    );
    const storage = receipt(ctx, record.active);
    save(ctx, record, {
      phase: "ready",
      storage,
      pending: null,
      outcome: "restored",
      bootId: null,
      error: null,
      failedData: old,
    });
    console.log(
      "Restored " +
        record.active.commit +
        ". Previous files retained in " +
        old,
    );
  }

  const drainSocket = (fd) => "/proc/self/fd/" + fd + "/drain.sock";

  function serveDrain(ctx, record, child, fd) {
    const directory = statSync(ctx.control);
    requireState(
      directory.uid === process.getuid() && !(directory.mode & 0o077),
      "Drain control requires a private launcher directory",
    );
    const socket = drainSocket(fd);
    if (present(socket)) {
      requireState(
        lstatSync(socket).isSocket(),
        "Unexpected drain socket entry",
      );
      rmSync(socket);
    }
    let gate;
    let pending;
    let held = false;
    function release() {
      held = false;
      if (gate !== undefined) closeSync(gate);
      gate = undefined;
    }
    function cancel() {
      if (child.connected) child.send({ type: "resume" });
      release();
    }
    const { attempt, bootId } = record;
    const server = createServer((req, res) => {
      const reply = (status, result) => {
        res.writeHead(status, { Connection: "close" });
        res.end(JSON.stringify({ attempt, bootId, result }));
      };
      const seconds = Number(req.headers["x-drain-seconds"]);
      if (
        req.method !== "POST" ||
        req.headers["x-attempt"] !== attempt ||
        req.headers["x-boot"] !== bootId ||
        !["/drain", "/resume"].includes(req.url) ||
        !Number.isInteger(seconds) ||
        seconds < 1 ||
        seconds > 3600 ||
        !child.connected
      )
        return reply(409, "Wrong service boot or request");
      if (pending) return reply(409, "Another request is in progress");
      if (req.url === "/drain") {
        if (held) return reply(200, "drained");
        if (host.cli) {
          try {
            gate = lock(join(ctx.control, "installation.json"));
          } catch {
            return reply(409, "Cannot exclude CLI writers");
          }
        }
      }
      const token = randomUUID();
      const expected = req.url === "/drain" ? "drained" : "resumed";
      const finish = (error) => {
        if (pending !== finish) return;
        pending = undefined;
        clearTimeout(timer);
        child.off("message", receive);
        if (error) cancel();
        else if (expected === "drained") held = true;
        else release();
        if (!res.destroyed) reply(error ? 409 : 200, error ?? expected);
      };
      let reason = "Service did not confirm drain or resume";
      function receive(message) {
        if (message?.token !== token) return;
        if (message.type === expected) finish();
        else if (message.type === "busy" && typeof message.reason === "string")
          reason = "Still busy: " + message.reason;
        else finish("Service refused drain or resume");
      }
      pending = finish;
      const timer = setTimeout(() => finish(reason), seconds * 1000);
      res.once("close", () => finish("Operator disconnected"));
      child.on("message", receive);
      child.send({ type: req.url.slice(1), token });
    });
    server.on("error", (error) =>
      console.error("Drain control unavailable", error.message),
    );
    server.listen(socket);
    return () => {
      pending?.("Service stopped");
      server.close();
      server.closeAllConnections();
      release();
    };
  }

  async function controlDrain(ctx, command, seconds) {
    requireState(
      Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600,
      "Drain timeout must be 1 to 3600 seconds",
    );
    const { phase, attempt, bootId } = load(ctx);
    requireState(
      phase === "ready" && uuid(attempt) && uuid(bootId),
      "No confirmed service boot",
    );
    const fd = openSync(
      ctx.control,
      constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const response = await new Promise((resolve, reject) => {
        const req = requestHttp(
          {
            socketPath: drainSocket(fd),
            agent: false,
            method: "POST",
            path: "/" + command,
            headers: {
              "x-attempt": attempt,
              "x-boot": bootId,
              "x-drain-seconds": seconds,
            },
            signal: AbortSignal.timeout((seconds + 3) * 1000),
          },
          resolve,
        );
        req.on("error", reject);
        req.end();
      });
      let body = "";
      for await (const chunk of response) {
        body += chunk;
        requireState(body.length < 4096, "Invalid control reply");
      }
      const reply = JSON.parse(body);
      const current = load(ctx);
      requireState(
        reply.attempt === attempt &&
          reply.bootId === bootId &&
          current.phase === "ready" &&
          current.attempt === attempt &&
          current.bootId === bootId,
        "Service boot changed",
      );
      requireState(
        response.statusCode === 200 &&
          reply.result === (command === "drain" ? "drained" : "resumed"),
        reply.result,
      );
      console.log(body);
    } finally {
      closeSync(fd);
    }
  }

  function supervise(ctx, record, root, locks) {
    const switching = record.phase === "starting";
    const commit = switching ? record.pending.commit : record.active.commit;
    const attempt = record.attempt;
    const request = { protocol: 1, attempt, commit, ...ctx.paths };
    const selected = switching ? record.pending : record.active;
    receipt(
      ctx,
      switching && migration(selected) ? selected : record.active,
      record.storage,
    );
    const child = fork(
      join(root, "apps/api/dist/index.js"),
      [flag + JSON.stringify(request)],
      {
        cwd: ctx.home,
        env: { ...process.env, [installationVariable]: ctx.home },
        execArgv: [],
        stdio: ["ignore", "inherit", "inherit", "ipc", ...locks],
      },
    );
    let admitted = false;
    let closeDrain;
    let stopping = false;
    let failure = null;
    let killTimer;
    function stop(signal) {
      if (stopping) return;
      stopping = true;
      child.kill(signal);
      killTimer = setTimeout(() => child.kill("SIGKILL"), 15000);
      killTimer.unref();
    }
    function fail(error) {
      failure = error.message;
      console.error(failure);
      stop("SIGTERM");
    }
    process.once("SIGTERM", () => stop("SIGTERM"));
    process.once("SIGINT", () => stop("SIGINT"));
    child.on("error", fail);
    const deadline = setTimeout(
      () => fail(new Error("API readiness deadline exceeded")),
      60000,
    );
    child.once("message", (message) => {
      if (stopping) return;
      try {
        requireState(
          message?.protocol === 1 &&
            message.type === "ready" &&
            message.commit === commit &&
            message.attempt === attempt &&
            uuid(message.bootId) &&
            message.bootId !== record.bootId &&
            message.bootId !== record.migrationBoot,
          "Wrong release or boot confirmation",
        );
        receipt(ctx, selected, record.storage);
        record = save(ctx, record, {
          phase: "ready",
          active: selected,
          ...(switching
            ? {
                outcome: "completed",
                completed: [
                  ...record.completed,
                  stepProof(record, message.bootId),
                ],
              }
            : {}),
          pending: null,
          bootId: message.bootId,
          error: switching ? null : record.error,
        });
        admitted = true;
        clearTimeout(deadline);
        child.send({ type: "committed", attempt, bootId: message.bootId });
        if (message.drain === 1) {
          try {
            closeDrain = serveDrain(ctx, record, child, locks[0]);
          } catch (error) {
            console.error("Drain control unavailable", error.message);
          }
        }
      } catch (error) {
        fail(error);
      }
    });
    child.once("close", (code, signal) => {
      closeDrain?.();
      clearTimeout(deadline);
      clearTimeout(killTimer);
      if (!admitted) {
        const error =
          failure ||
          "API stopped before confirmation (" + (signal ?? code) + ")";
        console.error(error);
        save(ctx, record, { phase: switching ? "blocked" : "ready", error });
        process.exitCode = 78;
      } else process.exitCode = code ?? 1;
    });
  }

  function stepProof(record, bootId) {
    return {
      commit: record.pending.commit,
      attempt: record.attempt,
      bootId,
      epoch: record.pending.release.leave,
      reader: record.pending.release.ships,
      backupId: record.backupId,
      backup: record.backup,
      migrationBoot: record.migrationBoot,
    };
  }

  function migrateStep(ctx, record, root, locks) {
    const { operation, step, attempt, active, pending } = record;
    const request = {
      protocol: 2,
      operation,
      step,
      attempt,
      commit: pending.commit,
      from: active.commit,
      storage: record.storage,
      epoch: active.release.leave,
      reader: active.release.ships,
      ...ctx.paths,
    };
    return new Promise((resolve, reject) => {
      const child = fork(
        join(root, "apps/api/dist/update/maintenance.js"),
        [flag + JSON.stringify(request)],
        {
          cwd: ctx.home,
          env: { ...process.env, [installationVariable]: ctx.home },
          execArgv: [],
          stdio: ["ignore", "inherit", "inherit", "ipc", ...locks],
        },
      );
      let result = null;
      let error;
      function fail(reason) {
        error ??= reason;
        child.kill("SIGKILL");
      }
      const interrupted = () => fail(new Error("Migration interrupted"));
      process.once("SIGTERM", interrupted);
      process.once("SIGINT", interrupted);
      const timer = setTimeout(
        () => fail(new Error("Migration deadline exceeded")),
        300000,
      );
      child.on("error", fail);
      child.on("message", (message) => {
        if (
          result ||
          message?.protocol !== 2 ||
          message.type !== "migrated" ||
          message.operation !== operation ||
          message.step !== step ||
          message.commit !== pending.commit ||
          message.attempt !== attempt ||
          !uuid(message.bootId) ||
          message.bootId === record.bootId ||
          message.epoch !== pending.release.leave ||
          message.reader !== pending.release.ships
        )
          return fail(new Error("Wrong migration confirmation"));
        result = message.bootId;
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        process.off("SIGTERM", interrupted);
        process.off("SIGINT", interrupted);
        if (error || !result || code !== 0)
          reject(
            error ??
              new Error(
                "Migration failed before confirmation (" +
                  (signal ?? code) +
                  ")",
              ),
          );
        else resolve(result);
      });
    });
  }

  async function run(ctx, record, locks) {
    requireState(
      ["ready", "queued", "between", "backing-up"].includes(record.phase),
      "Recovery required for " +
        record.operation +
        ". Inspect status before restoring the verified backup.",
    );
    const previous = verifyRelease(ctx, record.base, record.active);
    receipt(ctx, record.active, record.storage);
    if (record.phase === "ready")
      return supervise(
        ctx,
        save(ctx, record, { attempt: randomUUID() }),
        previous,
        locks,
      );
    while (true) {
      let root;
      try {
        requireState(
          record.phase !== "backing-up",
          "Backup interrupted before candidate launch",
        );
        requireState(
          record.node === process.version &&
            record.platform === process.platform &&
            record.arch === process.arch,
          "Runtime changed since approval",
        );
        if (record.phase === "queued")
          requireState(
            isDeepStrictEqual(
              approvedRoute(ctx, record, record.target),
              record.route,
            ),
            "Changed candidate",
          );
        receipt(ctx, record.active, record.storage);
        const remaining = record.route.length - record.step;
        requireSpace(maintenanceSpace(ctx, host, remaining));
        record = save(ctx, record, {
          phase: "backing-up",
          backupId: record.step === 0 ? record.operation : randomUUID(),
          error: null,
        });
        const backup = snapshot(ctx, record);
        root = verifyRelease(ctx, record.base, record.pending);
        requireState(
          treeHash(ctx.paths.dataDir, ["."], true) === backup &&
            environmentHash(ctx) === record.environment,
          "Storage changed after backup",
        );
        requireSpace(maintenanceSpace(ctx, host, remaining - 1));
        record = save(ctx, record, {
          phase: migration(record.pending) ? "migrating" : "starting",
          attempt: randomUUID(),
          backup,
          migrationBoot: null,
        });
      } catch (error) {
        const message = error.message.slice(0, 1000);
        if (record.step > 0) {
          save(ctx, record, { phase: "between", error: message });
          throw error;
        }
        console.error("Activation stopped before startup: " + message);
        record = save(ctx, record, {
          phase: "ready",
          pending: null,
          outcome: "cancelled",
          error: message,
          attempt: randomUUID(),
        });
        return supervise(ctx, record, previous, locks);
      }
      if (record.phase === "starting")
        return supervise(ctx, record, root, locks);
      let bootId;
      let checkpoint;
      try {
        bootId = await migrateStep(ctx, record, root, locks);
        receipt(ctx, record.active, record.storage);
        requireState(
          environmentHash(ctx) === record.environment,
          "Environment changed during migration",
        );
        const { leave, ships } = record.pending.release;
        write(join(ctx.paths.dataDir, ".update-state.json"), {
          schema: 1,
          app: app,
          line: "stable",
          epoch: leave,
          reader: ships,
          commit: record.pending.commit,
          storage: record.storage,
        });
        receipt(ctx, record.pending, record.storage);
        checkpoint = treeHash(ctx.paths.dataDir, ["."], true, true);
      } catch (error) {
        save(ctx, record, {
          phase: "blocked",
          error: error.message.slice(0, 1000),
        });
        throw error;
      }
      if (record.pending.commit === record.target) {
        record = save(ctx, record, {
          phase: "starting",
          migrationBoot: bootId,
          attempt: randomUUID(),
        });
        return supervise(ctx, record, root, locks);
      }
      record = save(ctx, record, {
        phase: "between",
        checkpoint,
        active: record.pending,
        bootId,
        completed: [...record.completed, stepProof(record, bootId)],
        step: record.step + 1,
        pending: record.route[record.step + 1],
        backupId: null,
        backup: null,
        attempt: null,
      });
    }
  }

  function install() {
    const home = realpathSync(join(dirname(script), ".."));
    const state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
    const ctx = context(home, state);
    if (present(marker(home)))
      requireState(
        read(marker(home)).control === ctx.control && present(ctx.journal),
        "Inspect the existing launcher before reinstalling",
      );
    mkdirSync(ctx.control, { recursive: true, mode: 0o700 });
    lock(ctx.control);
    lock(ctx.paths.dataDir);
    const owner = marker(ctx.paths.dataDir);
    if (present(owner))
      requireState(
        read(owner).control === ctx.control && present(ctx.journal),
        "Data already belongs to a managed installation",
      );
    const path = join(ctx.control, "launcher.mjs");
    const installedKernel = join(ctx.control, "release-launcher.mjs");
    const installedSpace = join(ctx.control, "update-space.mjs");
    if (present(ctx.journal)) {
      if (host.cli) lock(join(ctx.control, "installation.json"));
      const record = load(ctx);
      requireState(
        record.phase === "ready",
        "Resolve the pending operation before reinstalling",
      );
      verifyRelease(ctx, record.base, record.active);
      receipt(ctx, record.active, record.storage);
      requireState(
        sha(readFileSync(path)) === sha(readFileSync(script)) &&
          sha(readFileSync(installedKernel)) === sha(readFileSync(kernel)) &&
          sha(readFileSync(installedSpace)) === sha(readFileSync(spaceModule)),
        "A different launcher is installed. Review the supervisor upgrade separately.",
      );
    } else {
      const commit = git(home, "rev-parse", "HEAD");
      const active = {
        commit,
        target: commit,
        release: read(join(home, "update-route.json")),
        fingerprint: fingerprint(home),
      };
      requireState(
        selection(active) && !migration(active),
        "Install on a confirmed ordinary release",
      );
      verifyRelease(ctx, commit, active);
      const storage = receipt(ctx, active);
      mkdirSync(join(ctx.control, "backups"), { mode: 0o700 });
      copyFileSync(spaceModule, installedSpace, constants.COPYFILE_EXCL);
      sync(installedSpace);
      copyFileSync(kernel, installedKernel, constants.COPYFILE_EXCL);
      sync(installedKernel);
      copyFileSync(script, path, constants.COPYFILE_EXCL);
      sync(path);
      write(join(ctx.control, "installation.json"), { home, state });
      save(
        ctx,
        {
          schema: 2,
          app: app,
          generation: 0,
          home,
          paths: ctx.paths,
          base: commit,
          storage,
          active,
          bootId: null,
          phase: "ready",
          pending: null,
          operation: null,
          attempt: null,
          backup: null,
          error: null,
        },
        {},
      );
    }
    if (!present(owner)) write(owner, { control: ctx.control });
    if (!present(marker(home))) write(marker(home), { control: ctx.control });
    console.log(path);
  }

  async function main() {
    const [command, argument, mode, ...extra] = process.argv.slice(2);
    if (command === "fingerprint")
      return console.log(fingerprint(realpathSync(".")));
    if (command === "check-unmanaged")
      return requireState(
        !present(marker(realpathSync(join(dirname(script), "..")))),
        "Use the installed release launcher for managed updates",
      );
    if (command === "install") return install();
    const binding = read(join(dirname(script), "installation.json"));
    const ctx = context(binding.home, binding.state);
    requireState(
      ctx.control === dirname(script),
      "Incorrect launcher location",
    );
    if (command === "status")
      return console.log(JSON.stringify(load(ctx), null, 2));
    requireState(
      read(marker(ctx.home)).control === ctx.control,
      "Launcher installation changed",
    );
    if (present(ctx.paths.dataDir)) {
      const owner = marker(ctx.paths.dataDir);
      requireState(
        present(owner) && read(owner).control === ctx.control,
        "Managed data binding changed",
      );
    }
    if (
      (command === "drain" || command === "resume") &&
      !mode &&
      !extra.length
    ) {
      requireState(
        argument === undefined ||
          (command === "drain" && /^[1-9][0-9]{0,3}$/.test(argument)),
        "Use drain [seconds] or resume",
      );
      return controlDrain(
        ctx,
        command,
        Number(argument ?? (command === "drain" ? 60 : 5)),
      );
    }
    if (command === "plan" && !mode && !extra.length) {
      const record = load(ctx);
      requireState(record.phase === "ready", "An operation is already pending");
      verifyRelease(ctx, record.base, record.active);
      receipt(ctx, record.active, record.storage);
      const route = approvedRoute(ctx, record, argument);
      const space = maintenanceSpace(ctx, host, route.length);
      console.log(
        JSON.stringify(
          {
            from: record.active.commit,
            target: argument,
            backups: route.length,
            space,
            requiresMigrationApproval: route.some(migration),
            steps: route.map(({ commit, release }) => ({ commit, ...release })),
          },
          null,
          2,
        ),
      );
      requireSpace(space);
      return;
    }
    if (command === "prepare") {
      const record = load(ctx);
      requireState(
        record.phase === "ready" &&
          commitId(argument) &&
          (!mode || mode === "--offline") &&
          !extra.length,
        "Expected prepare TARGET_SHA [--offline] on an active installation",
      );
      const root = verifyRelease(ctx, record.base, record.active);
      receipt(ctx, record.active, record.storage);
      execFileSync(
        process.execPath,
        [
          join(root, "scripts/prepare-update.mjs"),
          argument,
          ...(mode ? [mode] : []),
        ],
        {
          cwd: ctx.home,
          stdio: "inherit",
          env: {
            ...process.env,
            XDG_STATE_HOME: ctx.state,
            [installationVariable]: ctx.home,
            UPDATE_LAUNCHER_SPACE: JSON.stringify(
              maintenanceCosts(ctx, host, 1),
            ),
          },
        },
      );
      return;
    }
    if (host.cli && command === "rag") {
      const gate = lock(join(ctx.control, "installation.json"), true);
      const record = load(ctx);
      requireState(
        record.phase === "ready",
        "CLI is blocked during activation or recovery",
      );
      const root = verifyRelease(ctx, record.base, record.active);
      receipt(ctx, record.active, record.storage);
      const request = {
        protocol: 1,
        attempt: randomUUID(),
        commit: record.active.commit,
        ...ctx.paths,
      };
      const child = fork(
        join(root, "apps/api/dist/cli.js"),
        [flag + JSON.stringify(request), ...process.argv.slice(3)],
        {
          cwd: ctx.home,
          env: { ...process.env, [installationVariable]: ctx.home },
          execArgv: [],
          stdio: ["inherit", "inherit", "inherit", "ipc", gate],
        },
      );
      for (const signal of ["SIGINT", "SIGTERM"])
        process.once(signal, () => child.kill(signal));
      child.once("close", (code) => {
        process.exitCode = code ?? 1;
      });
      return;
    }
    const locks = [lock(ctx.control)];
    if (host.cli && (command === "activate" || command === "restore"))
      locks.push(lock(join(ctx.control, "installation.json")));
    const record = load(ctx);
    if (record.phase !== "restoring" || present(ctx.paths.dataDir))
      locks.push(lock(ctx.paths.dataDir));
    if (
      command === "activate" &&
      (!mode || mode === "--allow-migrations") &&
      !extra.length
    ) {
      requireState(record.phase === "ready", "An operation is already pending");
      verifyRelease(ctx, record.base, record.active);
      receipt(ctx, record.active, record.storage);
      const route = approvedRoute(ctx, record, argument);
      requireState(
        !route.some(migration) || mode === "--allow-migrations",
        "Review the migration route before approving with --allow-migrations",
      );
      requireSpace(maintenanceSpace(ctx, host, route.length));
      const operation = randomUUID();
      save(ctx, record, {
        phase: "queued",
        operation,
        target: argument,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        checkpoint: null,
        route,
        step: 0,
        completed: [],
        pending: route[0],
        backupId: operation,
        outcome: null,
        attempt: null,
        backup: null,
        environment: environmentHash(ctx),
        error: null,
        failedData: null,
        recovery: null,
        restoredHash: null,
      });
      console.log(
        "Queued " +
          argument +
          " for the next service start. Operation " +
          operation,
      );
    } else if (
      (command === "verify-backup" || command === "restore") &&
      !mode &&
      !extra.length
    ) {
      requireState(
        ["migrating", "starting", "blocked", "restoring"].includes(
          record.phase,
        ) && argument === record.operation,
        "Expected " + command + " with the interrupted operation ID",
      );
      if (command === "verify-backup") {
        const backup = verifiedBackup(ctx, record);
        requireState(
          fileHash(join(dirname(backup), "environment")) === record.environment,
          "Invalid environment backup",
        );
        return console.log(
          JSON.stringify({
            operation: record.operation,
            backupId: record.backupId,
            commit: record.active.commit,
            verified: true,
          }),
        );
      }
      restore(ctx, record);
    } else if (command === "run" && !argument) {
      return run(ctx, record, locks);
    } else
      throw new Error(
        "Expected status, prepare, plan, activate, run, verify-backup or restore",
      );
  }

  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 78;
  }
}
