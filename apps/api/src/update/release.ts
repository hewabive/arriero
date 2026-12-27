import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type Release = {
  schema: 1;
  app: string;
  line: "stable";
  enter: number;
  leave: number;
  previous: string | null;
  needs: number;
  ships: number;
  writes: "none" | "state";
};

export type ReleaseStep = Release & { commit: string };

export function fullCommit(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

export function verifyBuild(root: string, app: string, commit: string) {
  const { release, commit: built } = readBuild(root, app);
  const source = releaseAt(root, app, commit);
  if (
    built !== commit ||
    (Object.keys(release) as (keyof Release)[]).some(
      (key) => release[key] !== source[key],
    )
  )
    throw new Error("Build metadata differs from the pinned commit");
}

function level(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseRelease(raw: unknown, app: string): Release {
  const item = raw as Partial<Release> | null;
  if (
    item?.schema !== 1 ||
    item.app !== app ||
    item.line !== "stable" ||
    !level(item.enter) ||
    !level(item.leave) ||
    (item.leave !== item.enter && item.leave !== item.enter + 1) ||
    !level(item.needs) ||
    !level(item.ships) ||
    item.ships < item.needs ||
    (item.enter === 1 ? item.previous !== null : !fullCommit(item.previous)) ||
    (item.writes !== "state" && item.writes !== "none") ||
    Object.keys(item).length !== 9
  )
    throw new Error("Unsupported update-route.json for " + app);
  return item as Release;
}

export function readJson(path: string): unknown {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 16384)
    throw new Error("Invalid update metadata at " + path);
  return JSON.parse(readFileSync(path, "utf8"));
}

export function localRelease(root: string, app: string): Release {
  return parseRelease(readJson(resolve(root, "update-route.json")), app);
}

export function readBuild(root: string, app: string) {
  const raw = readJson(resolve(root, "apps/api/dist/update-build.json")) as {
    commit?: unknown;
    release?: unknown;
  };
  if (raw?.commit !== null && !fullCommit(raw?.commit))
    throw new Error("Invalid build identity");
  return { commit: raw.commit, release: parseRelease(raw.release, app) };
}

export function checkBuild(root: string, app: string) {
  const release = localRelease(root, app);
  const dist = resolve(root, "apps/api/dist");
  if (
    release.enter === 1 &&
    release.leave === 1 &&
    release.needs === 1 &&
    release.writes === "none"
  )
    return release;
  if (!lstatSync(resolve(dist, "index.js"), { throwIfNoEntry: false }))
    return release;
  const manual =
    "MANUAL_UPGRADE_REQUIRED. Stop the service and follow the verified bootstrap procedure in the release documentation. Do not pull main again.";
  if (!lstatSync(resolve(dist, "update-build.json"), { throwIfNoEntry: false }))
    throw new Error(manual);
  const { release: previous } = readBuild(root, app);
  if (
    previous.leave !== release.enter ||
    previous.ships < release.needs ||
    release.enter !== release.leave ||
    release.writes === "state"
  )
    throw new Error(manual);
  return release;
}

function git(root: string, args: string[]) {
  return execFileSync(
    "git",
    ["--no-replace-objects", "--no-optional-locks", ...args],
    {
      cwd: root,
      timeout: 5000,
      maxBuffer: 65536,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
}

function ancestor(root: string, from: string, to: string) {
  if (!fullCommit(from) || !fullCommit(to))
    throw new Error("Expected full release commits");
  git(root, ["merge-base", "--is-ancestor", from, to]);
}

export function releaseAt(
  root: string,
  app: string,
  commit: string,
): ReleaseStep {
  if (
    !fullCommit(commit) ||
    git(root, ["cat-file", "-t", commit]).toString().trim() !== "commit"
  )
    throw new Error("Expected a release commit");
  const reserved = git(root, [
    "ls-tree",
    "--name-only",
    commit,
    "--",
    "data",
    "runtime",
    ".env",
    "apps/api/dist",
    "apps/web/dist",
    "node_modules",
  ])
    .toString()
    .trim();
  if (reserved)
    throw new Error("Release tracks reserved installation paths: " + reserved);
  const entry = git(root, [
    "ls-tree",
    "-z",
    commit,
    "--",
    "update-route.json",
  ]).toString();
  const blob = /^100644 blob ([0-9a-f]{40})\tupdate-route\.json\x00$/.exec(
    entry,
  )?.[1];
  if (!blob) throw new Error("Missing regular update-route.json at " + commit);
  const data = git(root, ["cat-file", "blob", blob]);
  if (data.length > 16384) throw new Error("Oversized release metadata");
  return {
    ...parseRelease(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)),
      app,
    ),
    commit,
  };
}

export function planReleases(
  root: string,
  app: string,
  from: string,
  target: string,
): ReleaseStep[] {
  if (
    git(root, ["rev-parse", "--is-shallow-repository"]).toString().trim() !==
    "false"
  )
    throw new Error("Full Git history is required");
  ancestor(root, from, target);
  const here = releaseAt(root, app, from);
  if (from === target) return [];
  const reverse: ReleaseStep[] = [];
  const seen = new Set<string>();
  let cursor = target;
  while (true) {
    if (seen.has(cursor) || seen.size >= 32)
      throw new Error("Invalid or excessive update route");
    seen.add(cursor);
    const step = releaseAt(root, app, cursor);
    reverse.push(step);
    if (step.enter === here.leave) break;
    if (step.enter < here.leave || !step.previous)
      throw new Error("Unsupported state transition");
    cursor = step.previous;
  }
  const steps = reverse.reverse();
  let current = here;
  for (const step of steps) {
    const expected =
      current.leave > current.enter ? current.commit : current.previous;
    if (
      current.commit === step.commit ||
      current.leave !== step.enter ||
      step.previous !== expected ||
      step.needs > current.ships ||
      step.ships < current.ships ||
      (step.commit !== target && step.leave === step.enter)
    )
      throw new Error("Incompatible intermediate release " + step.commit);
    ancestor(root, current.commit, step.commit);
    current = step;
  }
  return steps;
}

export function directTarget(
  root: string,
  app: string,
  from: string,
  target: string,
) {
  const steps = planReleases(root, app, from, target);
  const next = steps[0];
  if (
    next &&
    (steps.length > 1 || next.leave !== next.enter || next.writes === "state")
  ) {
    throw new Error(
      "Verified backup and manual transition required. Next release " +
        next.commit,
    );
  }
  return target;
}
