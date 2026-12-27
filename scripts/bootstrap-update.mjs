import { execFileSync } from "node:child_process";
import {
  constants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { pathToFileURL } from "node:url";

function git(...args) {
  return execFileSync(
    "git",
    ["--no-optional-locks", "--no-replace-objects", ...args],
    { encoding: "utf8" },
  ).trim();
}

function verify(commit) {
  if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain"))
    throw new Error("Checkout changed or dirty");
}

const stat = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function identity(path) {
  const info = stat(path);
  if (!info) return null;
  if (info.isSymbolicLink() || realpathSync(path) !== path)
    throw new Error("Refusing a redirected installation path: " + path);
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
}

function locations(policy) {
  const root = realpathSync(".");
  const prefix = policy.app.toUpperCase().replaceAll("-", "_") + "_";
  const installed = process.env[prefix + "INSTALLATION_DIR"];
  if (installed && installed !== root)
    throw new Error("Use the original installation checkout");
  const envFile = join(root, ".env");
  const file = stat(envFile);
  if (file && !file.isFile()) throw new Error("Expected a regular .env");
  const env = {
    ...(file &&
    !(
      policy.app === "rag-manager" &&
      process.env.RAG_MANAGER_LOAD_ENV_FILE === "0"
    )
      ? parseEnv(readFileSync(envFile, "utf8"))
      : {}),
    ...process.env,
  };
  const value = (key) =>
    env[prefix + key] ??
    (policy.legacy &&
      env[policy.legacy.toUpperCase().replaceAll("-", "_") + "_" + key]);
  const home = resolve(root, value("HOME") || ".");
  const dataDir = resolve(root, value("DATA_DIR") || join(home, "data"));
  const configDir = resolve(
    root,
    value("CONFIG_DIR") || join(dataDir, "config"),
  );
  return { root, dataDir, configDir };
}

async function inspector(sha, app, name) {
  const source = ["input-policy", "input"]
    .map((file) => git("show", sha + ":apps/api/src/update/" + file + ".ts"))
    .join("\n");
  const code = Buffer.from(stripTypeScriptTypes(source)).toString("base64");
  const { inputPolicy, inspectFiles, inspectInput, sourceName } = await import(
    "data:text/javascript;base64," + code
  );
  if (inputPolicy.app !== app || (name !== app && name !== inputPolicy.legacy))
    throw new Error("Wrong adoption policy");
  const { DatabaseSync } = await import("node:sqlite");
  const { dataDir } = locations(inputPolicy);
  const directory = identity(dataDir);
  if (!directory)
    throw new Error("Missing data directory. Verify the service environment.");
  if (process.platform === "linux") {
    const fd = openSync(dataDir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      execFileSync("flock", ["--exclusive", "--nonblock", "3"], {
        stdio: ["ignore", "ignore", "pipe", fd],
      });
    } catch (cause) {
      throw new Error(
        "Cannot lock the data directory. Stop all writers and check flock.",
        { cause },
      );
    }
  }
  return () => {
    const paths = locations(inputPolicy);
    const { root, configDir } = paths;
    if (
      paths.dataDir !== dataDir ||
      identity(dataDir) !== directory ||
      !stat(dataDir)?.isDirectory() ||
      !stat(configDir)?.isDirectory()
    )
      throw new Error(
        "Expected the existing data and configuration directories",
      );
    const marker = "." + app + "-launcher.json";
    const exists = (file) => !!stat(join(dataDir, file));
    if (
      stat(join(root, marker)) ||
      exists(marker) ||
      exists(".update-state.json")
    )
      throw new Error(
        "Already adopted or managed. Check the existing update state.",
      );
    const file = sourceName(inputPolicy, exists);
    if (!file)
      throw new Error(
        "Missing source database. Verify the service environment.",
      );
    const database = join(dataDir, file);
    const evidence = () => {
      if (!stat(database)?.isFile())
        throw new Error("Expected a regular database");
      for (const suffix of ["-wal", "-journal"]) {
        const sidecar = stat(database + suffix);
        if (sidecar && (!sidecar.isFile() || sidecar.size !== 0n))
          throw new Error(
            "Unresolved SQLite " +
              suffix +
              ". Stop writers and recover with the old application. Never delete journal files.",
          );
      }
      return [dataDir, configDir, database, join(root, ".env")].map(identity);
    };
    const before = evidence();
    inspectFiles(inputPolicy, configDir);
    const url = pathToFileURL(database);
    url.search = "immutable=1";
    const input = new DatabaseSync(url.href, { readOnly: true });
    try {
      const format = inspectInput(input, inputPolicy);
      if (input.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok")
        throw new Error("Source database failed SQLite quick_check");
      if (!isDeepStrictEqual(before, evidence()))
        throw new Error("Storage changed during inspection");
      return { paths, database, format, identity: before };
    } finally {
      input.close();
    }
  };
}

async function bootstrap(sha, mode, offline, ...extra) {
  if (
    !/^[a-f0-9]{40}$/.test(sha ?? "") ||
    !["--plan", "--inspect-stopped", "--apply-stopped"].includes(mode) ||
    (offline !== undefined &&
      (mode !== "--apply-stopped" || offline !== "--offline")) ||
    extra.length
  )
    throw new Error(
      "Usage: node bootstrap-update.mjs <verified full commit> [--plan|--inspect-stopped|--apply-stopped [--offline]]",
    );
  if (
    realpathSync(".") !== realpathSync(git("rev-parse", "--show-toplevel")) ||
    git("rev-parse", "--is-shallow-repository") !== "false"
  )
    throw new Error("Run in the root of a full checkout");
  const from = git("rev-parse", "HEAD");
  const branch = git("symbolic-ref", "--short", "HEAD");
  const upstream = git("rev-parse", "--abbrev-ref", "@{u}");
  verify(from);
  if (git("cat-file", "-t", sha) !== "commit")
    throw new Error("Expected the tag's peeled commit");
  git("merge-base", "--is-ancestor", from, sha);
  git("merge-base", "--is-ancestor", sha, "@{u}");
  if (
    git(
      "ls-tree",
      "--name-only",
      sha,
      "--",
      "data",
      "runtime",
      ".env",
      "apps/api/dist",
      "apps/web/dist",
      "node_modules",
    )
  )
    throw new Error("Adoption build tracks reserved installation paths");
  const { name } = JSON.parse(readFileSync("package.json", "utf8"));
  const release = JSON.parse(git("show", sha + ":update-route.json"));
  if (
    !name ||
    !["arriero", "llm-arena", "rag-manager"].includes(release.app) ||
    (release.app !== name &&
      !(name === "llama-manager" && release.app === "arriero")) ||
    release.line !== "stable" ||
    release.schema !== 1 ||
    release.enter !== 1 ||
    release.leave !== 1 ||
    release.previous !== null ||
    release.needs !== 1 ||
    release.ships !== 1 ||
    release.writes !== "none"
  )
    throw new Error("Expected a compatible adoption build for " + name);
  const plan = {
    name,
    app: release.app,
    branch,
    upstream,
    from,
    adoption: sha,
    node: process.version,
  };
  if (mode === "--plan") {
    console.log(JSON.stringify({ ...plan, storage: "unchecked" }, null, 2));
    console.log(
      "Stop all writers, run --inspect-stopped and verify a complete backup before --apply-stopped.",
    );
    return;
  }
  const inspect = await inspector(sha, release.app, name);
  const storage = inspect();
  console.log(JSON.stringify({ ...plan, storage }, null, 2));
  if (mode === "--inspect-stopped") return;
  const env = offline
    ? {
        ...process.env,
        npm_config_offline: "true",
        COREPACK_ENABLE_NETWORK: "0",
      }
    : process.env;
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-",
      JSON.stringify({ inPlace: true, target: sha, offline: !!offline }),
    ],
    {
      input: git("show", sha + ":scripts/update-space.mjs"),
      stdio: ["pipe", "inherit", "inherit"],
      env,
    },
  );
  verify(from);
  if (!isDeepStrictEqual(inspect(), storage))
    throw new Error("Storage changed before adoption");
  git("merge", "--ff-only", "--no-overwrite-ignore", sha);
  verify(sha);
  for (const args of [
    [
      "install",
      "--frozen-lockfile",
      ...(offline ? ["--offline", "--fetch-retries=0"] : []),
    ],
    ["build"],
  ]) {
    execFileSync("pnpm", args, { stdio: "inherit", env });
    verify(sha);
  }
  const built = JSON.parse(
    readFileSync("apps/api/dist/update-build.json", "utf8"),
  );
  if (
    built.commit !== sha ||
    git("symbolic-ref", "--short", "HEAD") !== branch ||
    git("rev-parse", "--abbrev-ref", "@{u}") !== upstream
  )
    throw new Error("Unexpected build or branch identity");
  console.log(
    "Build verified. Start the service and check confirmedCommit before continuing.",
  );
}

try {
  await bootstrap(
    process.argv[2],
    process.argv[3] ?? "--plan",
    ...process.argv.slice(4),
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
