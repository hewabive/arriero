import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";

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

function bootstrap(sha, mode, offline, ...extra) {
  if (
    !/^[a-f0-9]{40}$/.test(sha ?? "") ||
    !["--plan", "--apply-stopped"].includes(mode) ||
    (offline !== undefined &&
      (mode !== "--apply-stopped" || offline !== "--offline")) ||
    extra.length
  )
    throw new Error(
      "Usage: node bootstrap-update.mjs <verified full commit> [--plan|--apply-stopped [--offline]]",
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
    release.app !== name ||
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
  console.log(
    JSON.stringify({ name, branch, upstream, from, adoption: sha }, null, 2),
  );
  if (mode === "--plan") {
    console.log(
      "Stop the service and other writers, then verify a complete backup before --apply-stopped.",
    );
    return;
  }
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
  bootstrap(
    process.argv[2],
    process.argv[3] ?? "--plan",
    ...process.argv.slice(4),
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
