import { execFileSync } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkBuild,
  directTarget,
  fullCommit,
  localRelease,
  planReleases,
  readJson,
  releaseAt,
  verifyBuild,
} from "../apps/api/src/update/release.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const { name: app } = readJson(resolve(root, "package.json"));
const git = (...args) =>
  execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: root,
    encoding: "utf8",
  }).trim();
const head = () => git("rev-parse", "--verify", "HEAD");
function assertSource(commit) {
  if (!fullCommit(commit) || head() !== commit || git("status", "--porcelain"))
    throw new Error("Expected the clean, unchanged source checkout");
}

function main(action) {
  if (action === "guard") {
    checkBuild(root, app);
    return;
  }
  if (action === "stamp") {
    const release = localRelease(root, app);
    const commit = existsSync(resolve(root, ".git")) ? head() : null;
    writeFileSync(
      resolve(root, "apps/api/dist/update-build.json"),
      JSON.stringify({ commit, release }) + "\n",
    );
    return;
  }
  if (action === "verify") {
    const previous = process.argv[3];
    const candidate = head();
    const release = releaseAt(root, app, candidate);
    const { scripts } = JSON.parse(git("show", candidate + ":package.json"));
    const guard = "node scripts/update-release.mjs guard";
    if (
      scripts?.["pnpm:devPreinstall"] !== guard ||
      !scripts?.build?.startsWith(guard + " && ")
    )
      throw new Error("Missing legacy installation or build guard");
    if (previous === "--initial") {
      if (
        release.enter !== 1 ||
        release.leave !== 1 ||
        release.needs !== 1 ||
        release.ships !== 1 ||
        release.writes !== "none"
      )
        throw new Error("Expected the initial compatible release");
      return;
    }
    const plan = planReleases(root, app, previous, candidate);
    if (plan.length !== 1)
      throw new Error("Expected the immediately preceding published tip");
    const prior = releaseAt(root, app, previous);
    const first = plan[0].previous || process.argv[4];
    const oldest = releaseAt(root, app, first);
    if (
      oldest.leave !== prior.leave ||
      oldest.ships < plan[0].needs ||
      (!plan[0].previous && (oldest.enter !== 1 || oldest.leave !== 1))
    )
      throw new Error("Incompatible with the oldest supported reader");
    git("merge-base", "--is-ancestor", first, previous);
    return;
  }
  if (action !== "plan" && action !== "run")
    throw new Error("Expected plan, run, guard, stamp or verify");
  const from = head();
  assertSource(from);
  verifyBuild(root, app, from);
  git("fetch", "--quiet");
  const target = git("rev-parse", "--verify", "@{u}");
  const steps = planReleases(root, app, from, target);
  console.log(JSON.stringify({ app, from, target, steps }, null, 2));
  if (action === "plan") return;
  directTarget(root, app, from, target);
  execFileSync(
    process.execPath,
    [
      resolve(root, "scripts/update-space.mjs"),
      JSON.stringify({ inPlace: true, target }),
    ],
    { cwd: root, stdio: "inherit" },
  );
  assertSource(from);
  git("merge", "--ff-only", "--no-overwrite-ignore", target);
  assertSource(target);
  for (const args of [["install", "--frozen-lockfile"], ["build"]]) {
    execFileSync("pnpm", args, { cwd: root, stdio: "inherit" });
    assertSource(target);
  }
  verifyBuild(root, app, target);
}

try {
  main(process.argv[2]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
