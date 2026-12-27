import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  fullCommit,
  planReleases,
  readJson,
  releaseAt,
} from "../apps/api/src/update/release.ts";

const root = realpathSync(".");
const packageName = readJson(join(root, "package.json")).name;
const app = packageName === "llama-manager" ? "arriero" : packageName;
const bundleName = "source.bundle";
const proofName = "lockfile-verified.jsonl";
const inside = (base, path) => path === base || path.startsWith(base + sep);
const digest = (value) => /^[a-f0-9]{64}$/.test(value ?? "");

function requireInput(valid, message) {
  if (!valid) throw new Error(message);
}

function environment(home) {
  return {
    PATH: (process.env.PATH ?? "")
      .split(delimiter)
      .filter(
        (entry) =>
          isAbsolute(entry) &&
          !inside(root, entry) &&
          !entry.endsWith("/node_modules/.bin"),
      )
      .join(delimiter),
    HOME: home,
    TMPDIR: home,
    CI: "true",
    LANG: "C.UTF-8",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    COREPACK_ENABLE_NETWORK: "0",
  };
}

function git(cwd, ...args) {
  return execFileSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: environment(tmpdir()),
      stdio: ["ignore", "pipe", "inherit"],
    },
  ).trim();
}

function fingerprint(directory) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  function visit(relative) {
    const path = join(directory, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(["directory", relative]));
      for (const name of readdirSync(path).sort()) visit(join(relative, name));
      return;
    }
    requireInput(
      stat.isFile() && stat.nlink === 1,
      "Unsafe offline entry " + relative,
    );
    hash.update(
      JSON.stringify(["file", relative, stat.size, Boolean(stat.mode & 0o111)]),
    );
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      let length;
      while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0)
        hash.update(buffer.subarray(0, length));
    } finally {
      closeSync(fd);
    }
  }
  visit("");
  return hash.digest("hex");
}

function createDirectory(path, run) {
  requireInput(
    !inside(root, path) && realpathSync(dirname(path)) === dirname(path),
    "Choose a new directory outside the checkout under an existing real directory",
  );
  mkdirSync(path, { mode: 0o700 });
  try {
    return run();
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
}

function fetchCommit(repo, source, ref) {
  git(
    repo,
    "fetch",
    "--quiet",
    "--no-recurse-submodules",
    "--no-tags",
    "--no-write-fetch-head",
    source,
    ref,
  );
}

function newMirror(work, source, commit) {
  const mirror = join(work, "mirror.git");
  git(work, "init", "--quiet", "--bare", "--template=", mirror);
  fetchCommit(mirror, source, commit);
  git(mirror, "update-ref", "--no-deref", "HEAD", commit);
  return mirror;
}

function description(repo, from, target, pnpm) {
  const releases = [
    releaseAt(repo, app, from),
    ...planReleases(repo, app, from, target),
  ];
  const inputs = releases.map(({ commit }) => {
    const entries = git(
      repo,
      "ls-tree",
      commit,
      "--",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ).split("\n");
    requireInput(
      entries.length === 3 &&
        entries.every((line) => /^100644 blob [a-f0-9]{40}\t/.test(line)),
      "Expected regular workspace inputs at " + commit,
    );
    const pkg = JSON.parse(git(repo, "show", commit + ":package.json"));
    requireInput(
      pkg.name === app &&
        (!pkg.packageManager || pkg.packageManager === "pnpm@" + pnpm),
      "Incompatible project or package manager at " + commit,
    );
    return {
      commit,
      lockfile: git(repo, "rev-parse", commit + ":pnpm-lock.yaml"),
    };
  });
  return {
    schema: 1,
    app,
    from,
    target,
    inputs,
    node: process.version,
    pnpm,
    platform: process.platform,
    arch: process.arch,
    libc: process.report.getReport().header.glibcVersionRuntime ?? null,
  };
}

function installInputs(work, mirror, inputs, cache, offline) {
  for (const { commit } of inputs) {
    const checkout = join(work, commit);
    const home = mkdtempSync(join(work, "home-"));
    console.error(
      offline ? "Checking offline install" : "Collecting packages",
      commit,
    );
    git(work, "init", "--quiet", "--template=", checkout);
    git(
      checkout,
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--no-recurse-submodules",
      mirror,
      commit,
    );
    git(checkout, "checkout", "--quiet", "--detach", commit);
    const env = {
      ...environment(home),
      XDG_CACHE_HOME: cache,
      XDG_DATA_HOME: cache,
      ...(offline ? { npm_config_offline: "true" } : {}),
    };
    const options = { cwd: checkout, env, stdio: ["ignore", 2, 2] };
    execFileSync(
      "pnpm",
      [
        "install",
        "--frozen-lockfile",
        "--package-import-method=copy",
        "--store-dir",
        join(cache, "pnpm/store"),
        ...(offline ? ["--offline", "--fetch-retries=0"] : []),
      ],
      options,
    );
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import Database from "better-sqlite3";const db=new Database(":memory:");db.prepare("select 1").get();db.close();',
      ],
      { ...options, cwd: join(checkout, "apps/api") },
    );
    requireInput(
      git(checkout, "rev-parse", "HEAD") === commit &&
        !git(checkout, "status", "--porcelain"),
      "Install changed the pinned checkout at " + commit,
    );
    rmSync(checkout, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

function copyCache(source, destination) {
  for (const name of [proofName, "store/v11/files", "store/v11/index.db"]) {
    const path = join(source, "pnpm", name);
    const output = join(destination, "pnpm", name);
    cpSync(path, output, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
  }
}

function exportKit(work, pnpm, from, target, kit) {
  requireInput(
    fullCommit(from) && fullCommit(target),
    "Expected full source and target commits",
  );
  const info = description(root, from, target, pnpm);
  return createDirectory(kit, () => {
    const mirror = newMirror(work, root, target);
    git(mirror, "bundle", "create", join(kit, bundleName), "HEAD");
    const cache = join(work, "cache");
    installInputs(work, mirror, info.inputs, cache, false);
    copyCache(cache, kit);
    writeFileSync(
      join(kit, "manifest.json"),
      JSON.stringify(info, null, 2) + "\n",
      {
        mode: 0o600,
        flag: "wx",
        flush: true,
      },
    );
    return { ...info, kit, sha256: fingerprint(kit) };
  });
}

function verifyDigest(kit, expected) {
  requireInput(
    digest(expected) &&
      realpathSync(kit) === kit &&
      fingerprint(kit) === expected,
    "Offline kit digest mismatch or redirected directory",
  );
}

function verifyKit(work, pnpm, kit, expected) {
  verifyDigest(kit, expected);
  const info = readJson(join(kit, "manifest.json"));
  requireInput(
    info?.schema === 1 &&
      info.app === app &&
      fullCommit(info.from) &&
      fullCommit(info.target),
    "Unexpected offline kit",
  );
  const bundle = join(kit, bundleName);
  requireInput(
    git(work, "bundle", "list-heads", bundle) === info.target + " HEAD",
    "Unexpected offline Git ref",
  );
  const mirror = newMirror(work, bundle, info.target);
  requireInput(
    isDeepStrictEqual(info, description(mirror, info.from, info.target, pnpm)),
    "Offline route or toolchain mismatch",
  );
  return { info, mirror };
}

function tracking() {
  const branch = git(root, "symbolic-ref", "HEAD");
  const upstream = git(root, "rev-parse", "--symbolic-full-name", "@{u}");
  requireInput(
    branch.startsWith("refs/heads/") &&
      /^refs\/remotes\/[^/]+\/.+/.test(upstream) &&
      !upstream.endsWith("/HEAD"),
    "Expected a remote-tracking upstream",
  );
  requireInput(
    !git(root, "status", "--porcelain"),
    "Expected a clean checkout",
  );
  return {
    branch,
    upstream,
    head: git(root, "rev-parse", "HEAD"),
    old: git(root, "rev-parse", upstream),
  };
}

function importKit(work, pnpm, kit, expected, destination) {
  requireInput(
    !inside(kit, destination),
    "Choose a cache outside the offline kit",
  );
  const source = tracking();
  verifyDigest(kit, expected);
  return createDirectory(destination, () => {
    copyCache(kit, destination);
    for (const name of ["manifest.json", bundleName])
      cpSync(join(kit, name), join(destination, name), {
        verbatimSymlinks: true,
      });
    const { info, mirror } = verifyKit(work, pnpm, destination, expected);
    git(mirror, "merge-base", "--is-ancestor", source.head, info.from);
    git(mirror, "merge-base", "--is-ancestor", source.old, info.target);
    rmSync(join(destination, bundleName));
    rmSync(join(destination, "manifest.json"));
    installInputs(work, mirror, info.inputs, destination, true);
    rmSync(join(destination, "pnpm/store/v11/projects"), {
      recursive: true,
      force: true,
    });
    fetchCommit(root, mirror, info.target);
    requireInput(
      isDeepStrictEqual(source, tracking()),
      "Checkout or upstream changed during import",
    );
    git(
      root,
      "update-ref",
      "--no-deref",
      source.upstream,
      info.target,
      source.old,
    );
    return { ...info, cache: destination, upstream: source.upstream };
  });
}

function main() {
  const [action, first, second, third, ...extra] = process.argv.slice(2);
  for (const key of Object.keys(process.env))
    if (key.startsWith("GIT_")) delete process.env[key];
  requireInput(
    ["arriero", "llm-arena", "rag-manager"].includes(app) &&
      git(root, "rev-parse", "--show-toplevel") === root &&
      git(root, "rev-parse", "--is-shallow-repository") === "false",
    "Run at the root of a full application checkout",
  );
  requireInput(
    first &&
      second &&
      !extra.length &&
      (action === "verify"
        ? !third
        : third && ["export", "import"].includes(action)),
    "Usage: offline-update.mjs export FROM TARGET NEW_DIR | verify KIT SHA256 | import KIT SHA256 NEW_CACHE",
  );
  const work = mkdtempSync(join(tmpdir(), "offline-update-"));
  try {
    const pnpm = execFileSync("pnpm", ["--version"], {
      cwd: work,
      env: environment(work),
      encoding: "utf8",
    }).trim();
    requireInput(
      process.platform === "linux" && /^11\.\d+\.\d+$/.test(pnpm),
      "Expected Linux and pnpm 11",
    );
    if (action === "export")
      return exportKit(work, pnpm, first, second, resolve(third));
    const kit = resolve(first);
    if (action === "import")
      return importKit(work, pnpm, kit, second, resolve(third));
    const { info } = verifyKit(work, pnpm, kit, second);
    return { ...info, verified: true };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify(main(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
