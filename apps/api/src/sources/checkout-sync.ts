import type { SourceBatchItem } from "@arriero/core";
import { comparePackageVersions } from "../envs/package-index.js";
import { assertGitRemoteUrl, runGit } from "../git/process.js";
import { selectLatestStableTag } from "./stable-tag.js";
import type { SourceRepositoryOperationRuntime } from "./operations.js";

export async function localGit(path: string, ...args: string[]) {
  const result = await runGit(
    path,
    ["--no-replace-objects", "--no-optional-locks", ...args],
    { localObjectsOnly: true, maxOutputBytes: 8 * 1024 * 1024 },
  );
  return result.stdout.trim();
}

export async function readTags(path: string) {
  const rows = await localGit(
    path,
    "for-each-ref",
    "--format=%(refname:strip=2) %(objectname) %(*objectname)",
    "refs/tags/",
  );
  const tags = new Map<string, string>();
  for (const line of rows.split("\n")) {
    const [name, oid, peeled] = line.split(" ");
    if (name && oid) tags.set(name, peeled || oid);
  }
  return tags;
}

export async function isAncestor(path: string, before: string, after: string) {
  const result = await runGit(
    path,
    ["--no-replace-objects", "merge-base", "--is-ancestor", before, after],
    { localObjectsOnly: true, allowExitCodes: [0, 1] },
  );
  return result.exitCode === 0;
}

export type Checkout = {
  path: string;
  origin: string;
  head: string;
  branch: string | null;
  tracking: "branch" | "stable-tag" | "publisher";
};

async function checkHead(repo: Checkout) {
  const { path, branch, origin, head } = repo;
  if ((await localGit(path, "remote", "get-url", "origin")) !== origin)
    throw new Error("Checkout origin differs from configured origin");
  if (
    (await localGit(path, "rev-parse", "HEAD")) !== head ||
    ((await localGit(path, "branch", "--show-current")) || null) !== branch
  )
    throw new Error("Checkout changed during operation");
  if (await localGit(path, "status", "--porcelain", "--untracked-files=normal"))
    throw new Error("Working tree has local changes");
}

function parseRemote(output: string) {
  const refs = new Map<string, string>();
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    const [oid, ref] = line.split("\t");
    if (!ref || !oid || !/^[a-f0-9]{40,64}$/.test(oid))
      throw new Error("Invalid Git reference listing");
    const name = ref.replace(/\^\{\}$/, "");
    if (!refs.has(name) || name !== ref) refs.set(name, oid);
  }
  return refs;
}

export async function inspectRemote(repo: Checkout, signal?: AbortSignal) {
  const { origin, path, branch, head, tracking } = repo;
  assertGitRemoteUrl(origin, { allowHttp: true, allowFile: true });
  if ((await localGit(path, "remote", "get-url", "origin")) !== origin)
    throw new Error("Checkout origin differs from configured origin");
  let ref = "HEAD";
  if (tracking === "publisher") ref = "refs/heads/main";
  else if (branch && tracking === "branch") {
    const upstream = await localGit(
      path,
      "for-each-ref",
      "--format=%(upstream:remotename) %(upstream:remoteref)",
      "refs/heads/" + branch,
    );
    if (!upstream.startsWith("origin refs/heads/"))
      throw new Error("Current branch must track a branch on origin");
    ref = upstream.slice(7);
  }
  const local = await readTags(path);
  const remote = parseRemote(
    (
      await runGit(path, ["ls-remote", "--", "origin", ref, "refs/tags/*"], {
        isolateRepository: true,
        killProcessGroup: true,
        maxOutputBytes: 8 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      })
    ).stdout,
  );
  const tags = [...remote.keys()]
    .filter((v) => v.startsWith("refs/tags/"))
    .map((v) => v.slice(10));
  if (tracking === "stable-tag") {
    const tag = selectLatestStableTag(tags);
    if (!tag) throw new Error("No stable release tag on origin");
    ref = "refs/tags/" + tag;
  }
  const commit = remote.get(ref);
  if (!commit) throw new Error("Missing upstream ref " + ref);
  const result: NonNullable<SourceBatchItem["remote"]> = {
    ref,
    commit,
    newTags: tags.filter((t) => !local.has(t)).length,
    localTags: [...local.keys()].filter((t) => !remote.has("refs/tags/" + t))
      .length,
    differentTags: tags.filter(
      (t) => local.has(t) && local.get(t) !== remote.get("refs/tags/" + t),
    ).length,
    relation: head === commit ? "same" : "different",
  };
  if (tracking === "stable-tag") {
    const current = selectLatestStableTag(
      [...local.keys()].filter((t) => local.get(t) === head),
    );
    if (current && commit !== head) {
      const delta = comparePackageVersions(current, ref.slice(10));
      if (delta !== 0) result.relation = delta > 0 ? "ahead" : "behind";
    }
  } else if (!branch) result.relation = "detached";
  else if (commit !== head) {
    const known = await runGit(
      path,
      ["--no-replace-objects", "cat-file", "-e", commit],
      { localObjectsOnly: true, allowExitCodes: [0, 1, 128] },
    );
    if (!known.exitCode)
      result.relation = (await isAncestor(path, head, commit))
        ? "behind"
        : (await isAncestor(path, commit, head))
          ? "ahead"
          : "diverged";
  }
  return result;
}

export async function syncCheckout(
  repo: Checkout,
  runtime: SourceRepositoryOperationRuntime,
  validate?: (target: string) => Promise<void>,
) {
  const { path, head, tracking, branch } = repo;
  await checkHead(repo);
  if (tracking === "publisher" && branch !== "main")
    throw new Error("Only a publisher's main branch can advance");
  const remote = await inspectRemote(repo, runtime.signal);
  if (remote.differentTags)
    throw new Error("Moved tag on origin. Review the conflicting refs first.");
  if (remote.relation === "diverged")
    throw new Error("Local and upstream histories diverged");
  if (tracking === "stable-tag" && remote.relation === "ahead")
    throw new Error("Local version is ahead of origin");
  runtime.onPhase?.({
    phase: "updating",
    message: "Fetching history and tags from origin.",
  });
  const options = {
    isolateRepository: true,
    timeoutMs: 600000,
    killProcessGroup: true,
    maxOutputBytes: 8 * 1024 * 1024,
    ...(runtime.signal ? { signal: runtime.signal } : {}),
    ...(runtime.onGitOutput ? { onOutput: runtime.onGitOutput } : {}),
  };
  await runGit(
    path,
    [
      "fetch",
      "--atomic",
      "--progress",
      "--no-prune",
      "--no-prune-tags",
      "--tags",
      "--no-recurse-submodules",
      "origin",
    ],
    options,
  );
  await checkHead(repo);
  if (remote.relation === "detached")
    return "Fetched history and tags. Kept the selected commit.";
  const stable = tracking === "stable-tag";
  const ref = stable
    ? remote.ref
    : remote.ref.replace("refs/heads/", "refs/remotes/origin/");
  const target = await localGit(
    path,
    "rev-parse",
    "--verify",
    ref + "^{commit}",
  );
  if (target !== remote.commit)
    throw new Error("Origin changed during sync. Check again.");
  if (validate) await validate(target);
  if (stable) {
    const tag = ref.slice(10);
    if (head === target) return "Already on " + tag + ".";
    runtime.onPhase?.({
      phase: "checking-out",
      message: "Checking out " + tag,
    });
    await runGit(
      path,
      ["checkout", "--no-overwrite-ignore", "--detach", target],
      options,
    );
    return "Checked out " + tag + " (" + target.slice(0, 12) + ").";
  }
  if (head === target) return "Branch is current. Fetched tags.";
  if (await isAncestor(path, target, head))
    return "Local commits retained. Branch is ahead of origin.";
  if (!(await isAncestor(path, head, target)))
    throw new Error("Local and upstream histories diverged");
  await checkHead(repo);
  await runGit(
    path,
    ["merge", "--no-overwrite-ignore", "--ff-only", "--no-autostash", target],
    options,
  );
  return "Fast-forwarded to " + target.slice(0, 12) + ".";
}
