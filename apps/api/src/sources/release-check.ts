import {
  SourceReleaseCheckSchema,
  type SourceReleaseCheck,
  type SourceRepositoryStatus,
} from "@arriero/core";

import { config } from "../config.js";
import { comparePackageVersions } from "../envs/package-index.js";
import { assertGitRemoteUrl, runGit } from "../git/process.js";
import { getSourceRepositoryStatus } from "./repository.js";
import { selectLatestStableTag } from "./stable-tag.js";

function compareRelease(
  local: SourceRepositoryStatus,
  tags: Map<string, string>,
  latestTag: string | null,
): SourceReleaseCheck["status"] {
  if (!latestTag) return "no-release";
  if (!local.latestTag || !local.currentCommit) return "unversioned";
  const upstream = tags.get(local.latestTag);
  if (upstream && upstream !== local.currentCommit) return "conflict";
  const order = comparePackageVersions(latestTag, local.latestTag);
  if (order > 0) return "newer";
  if (order < 0) return "local-ahead";
  return tags.get(latestTag) === local.currentCommit ? "current" : "conflict";
}

export async function checkSourceRelease(
  sourceId: string,
): Promise<SourceReleaseCheck> {
  const local = await getSourceRepositoryStatus(sourceId);
  if (local.tracking !== "stable-tag")
    throw new Error("This source follows a branch instead of stable releases");
  if (local.activeOperation)
    throw new Error("A source operation is already running");
  if (local.state !== "missing" && !local.valid)
    throw new Error(local.error ?? "Source checkout is unavailable");
  if (local.originMatches === false)
    throw new Error("Checkout origin differs from the configured origin");
  const originUrl = local.spec.originUrl;
  assertGitRemoteUrl(originUrl, { allowFile: true, allowHttp: true });
  const { stdout } = await runGit(
    config.releaseRoot,
    ["ls-remote", "--tags", "--", originUrl],
    { isolateRepository: true, killProcessGroup: true },
  );
  const tags = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const match =
      /^([a-f0-9]{40}|[a-f0-9]{64})\trefs\/tags\/([^\s^]+)(\^\{\})?$/.exec(
        line,
      );
    if (!match) throw new Error("Invalid release tag listing");
    const [, oid, tag, peeled] = match;
    if (peeled || !tags.has(tag!)) tags.set(tag!, oid!);
  }
  const latestTag = selectLatestStableTag([...tags.keys()]);
  return SourceReleaseCheckSchema.parse({
    sourceId,
    originUrl,
    localCommit: local.currentCommit,
    localTag: local.latestTag,
    latestTag,
    latestCommit: latestTag ? tags.get(latestTag) : null,
    status: compareRelease(local, tags, latestTag),
    checkedAt: new Date().toISOString(),
  });
}
