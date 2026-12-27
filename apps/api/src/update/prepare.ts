import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { releaseHost } from "./release-host.js";

import { runLoggedCommand } from "../jobs/exec.js";
import { isPathWithin } from "../path-utils.js";
import { findExecutableInPath } from "../system/tool-probe.js";
import { fullCommit, planReleases, readJson, verifyBuild } from "./release.js";

type Size = { bytes: number; entries: number };
type ReleaseSize = Size & { dependencies: Size };
type Allocation = Size & { purpose: string; path: string; copies?: number };

type Options = {
  root: string;
  sourceRoot?: string;
  maintenance?: Allocation[];
  from: string;
  target: string;
  offline: boolean;
  signal: AbortSignal;
  progress: (
    phase: "checkout" | "install" | "build" | "verify",
    step: string,
  ) => void;
  authorize?: () => void;
};

const { app } = releaseHost;
const git = ["git", "--no-replace-objects", "--no-optional-locks"];

function environment(
  root: string,
  home: string,
  offline: boolean,
): NodeJS.ProcessEnv {
  const path = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(
      (entry) =>
        isAbsolute(entry) &&
        !isPathWithin(root, entry) &&
        !entry.endsWith("/node_modules/.bin"),
    );
  return {
    PATH: path.join(delimiter),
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
    ...(offline
      ? { npm_config_offline: "true", COREPACK_ENABLE_NETWORK: "0" }
      : {}),
  };
}

async function regular(root: string, file: string) {
  const path = join(root, file);
  const stat = await lstat(path);
  if (!stat.isFile() || !stat.size || (await realpath(path)) !== path)
    throw new Error("Missing or unsafe release file " + file);
}

async function outsideCheckout(root: string, path: string) {
  if (!isAbsolute(path) || isPathWithin(root, path))
    throw new Error("Update storage must be outside the serving checkout");
  for (let parent = path; ; parent = dirname(parent)) {
    try {
      const resolved = await realpath(parent);
      if (resolved !== parent || isPathWithin(root, resolved))
        throw new Error("Refusing redirected update storage");
      return;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        parent === dirname(parent)
      )
        throw error;
    }
  }
}

export async function prepareUpdate(options: Options) {
  const { from, target, offline, signal, progress } = options;
  if (!fullCommit(from) || !fullCommit(target) || from === target)
    throw new Error("Expected two different full release commits");
  signal.throwIfAborted();
  const root = await realpath(options.root);
  const source = options.sourceRoot ? await realpath(options.sourceRoot) : root;
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
  const key = createHash("sha256").update(source).digest("hex").slice(0, 24);
  const base = join(state, app, "updates", key);
  const directory = join(base, target);
  const home = join(directory, "home");
  const env = environment(root, home, offline);
  const pnpm = findExecutableInPath("pnpm", env.PATH);
  if (!pnpm) throw new Error("pnpm is missing from the service PATH");
  const store = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local/share"),
    "pnpm/store",
  );
  await outsideCheckout(root, base);
  await outsideCheckout(root, store);
  if (source !== root) {
    await outsideCheckout(source, base);
    await outsideCheckout(source, store);
  }
  if (offline && process.env.XDG_CACHE_HOME) {
    const cache = process.env.XDG_CACHE_HOME;
    await outsideCheckout(root, cache);
    if (source !== root) await outsideCheckout(source, cache);
    env.XDG_CACHE_HOME = cache;
  }

  async function run(cwd: string, command: string[], capture = false) {
    signal.throwIfAborted();
    let tail = "";
    const result = await runLoggedCommand(command, {
      cwd,
      env,
      signal,
      collectStdout: capture,
      log: {
        write(chunk) {
          tail = (tail + chunk.toString()).slice(-2048);
        },
      },
    });
    signal.throwIfAborted();
    if (result.exitCode !== 0)
      throw new Error(
        command[0] + " failed (" + result.exitCode + ") " + tail.trim(),
      );
    return result.stdout.trim();
  }

  const branch = await run(source, [...git, "symbolic-ref", "HEAD"], true);
  async function verifySource() {
    options.authorize?.();
    if (
      (await run(source, [...git, "symbolic-ref", "HEAD"], true)) !== branch ||
      (await run(root, [...git, "rev-parse", "--show-toplevel"], true)) !==
        root ||
      (await run(root, [...git, "rev-parse", "--verify", "HEAD"], true)) !==
        from ||
      (await run(root, [...git, "status", "--porcelain"], true))
    )
      throw new Error("Source checkout changed or dirty");
    verifyBuild(root, app, from);
  }

  await verifySource();
  if (
    (await run(source, [...git, "rev-parse", "--verify", "@{u}"], true)) !==
    target
  )
    throw new Error("Target differs from the checked upstream. Plan again.");
  const steps = planReleases(source, app, from, target);
  const spaceTool = fileURLToPath(
    new URL("../../../../scripts/update-space.mjs", import.meta.url),
  );
  async function checkSpace(remaining?: ReleaseSize[]) {
    const request = {
      root,
      directory,
      store,
      offline,
      maintenance: options.maintenance,
      steps: steps.length,
      ...(remaining
        ? { remaining }
        : { commits: steps.map((step) => step.commit) }),
    };
    return JSON.parse(
      await run(
        source,
        [process.execPath, spaceTool, JSON.stringify(request)],
        true,
      ),
    ) as { space: unknown[]; remaining: ReleaseSize[] };
  }
  const { space, remaining } = await checkSpace();
  await mkdir(base, { recursive: true, mode: 0o700 });
  if ((await realpath(base)) !== base)
    throw new Error("Refusing a redirected staging directory");
  await mkdir(directory, { mode: 0o700 });
  try {
    await mkdir(home, { mode: 0o700 });
    const builds = [];
    for (const [index, step] of steps.entries()) {
      if (index) await checkSpace(remaining.slice(index));
      const { commit } = step;
      const candidate = join(directory, commit);
      progress("checkout", commit);
      await mkdir(candidate, { mode: 0o700 });
      await run(candidate, [...git, "init", "--quiet", "--template="]);
      await run(candidate, [
        ...git,
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--depth=1",
        source,
        commit,
      ]);
      await run(candidate, [...git, "checkout", "--quiet", "--detach", commit]);
      for (const file of [
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "update-route.json",
      ])
        await regular(candidate, file);
      const pkg = readJson(join(candidate, "package.json")) as {
        name?: string;
        packageManager?: string;
      };
      if (pkg.name !== app) throw new Error("Unexpected package identity");
      const tool = await run(candidate, [pnpm, "--version"], true);
      if (pkg.packageManager && pkg.packageManager !== "pnpm@" + tool)
        throw new Error("Candidate requires " + pkg.packageManager);
      progress("install", commit);
      await run(candidate, [
        pnpm,
        "install",
        "--frozen-lockfile",
        "--store-dir",
        store,
        "--package-import-method=copy",
        ...(offline ? ["--offline", "--fetch-retries=0"] : []),
      ]);
      progress("build", commit);
      await run(candidate, [pnpm, "build"]);
      progress("verify", commit);
      for (const file of [
        "apps/api/dist/index.js",
        "apps/api/dist/update-build.json",
        ...(releaseHost.buildInfo ? ["apps/api/dist/build-info.json"] : []),
        "apps/web/dist/index.html",
      ])
        await regular(candidate, file);
      verifyBuild(candidate, app, commit);
      if (
        releaseHost.buildInfo &&
        (
          readJson(join(candidate, "apps/api/dist/build-info.json")) as {
            commit?: string;
          }
        ).commit !== commit
      )
        throw new Error("API build stamp does not match the selected commit");
      await run(candidate, [
        process.execPath,
        "--check",
        "apps/api/dist/index.js",
      ]);
      await run(join(candidate, "apps/api"), [
        process.execPath,
        "--input-type=module",
        "-e",
        'import Database from "better-sqlite3"; import "@' +
          app +
          '/core"; const db = new Database(":memory:"); db.prepare("select 1").get(); db.close();',
      ]);
      if (
        (await run(candidate, [...git, "rev-parse", "HEAD"], true)) !==
          commit ||
        (await run(candidate, [...git, "status", "--porcelain"], true))
      )
        throw new Error("Build changed the pinned source");
      const fingerprint = await run(
        candidate,
        [
          process.execPath,
          fileURLToPath(
            new URL(
              "../../../../scripts/" + app + "-launcher.mjs",
              import.meta.url,
            ),
          ),
          "fingerprint",
        ],
        true,
      );
      builds.push({ commit, pnpm: tool, fingerprint });
    }
    await rm(home, { recursive: true });
    await verifySource();
    const receipt = {
      schema: 1,
      app,
      from,
      target,
      offline,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      space,
      steps,
      builds,
    };
    const pending = join(directory, "prepared.tmp");
    await writeFile(pending, JSON.stringify(receipt, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    signal.throwIfAborted();
    options.authorize?.();
    await rename(pending, join(directory, "prepared.json"));
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
