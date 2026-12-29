import {
  HELP_READER,
  type HelpComponent,
  type HelpReleaseIndex,
  type PublisherCoverage,
  type PublisherProbe,
} from "@arriero/core";
import {
  getArgumentCatalogAsync,
  llamaReferenceOptions,
} from "../arguments/catalog.js";
import { changedHelpLines } from "../arguments/docs-source.js";
import {
  extractGeneratedHelpBlock,
  hashHelpBlock,
} from "../arguments/generated-help.js";
import { normalizeHelpPayload } from "../arguments/help-source.js";
import { compareLlamaOptions } from "../engine-help/comparison.js";
import { HelpRepository } from "../engine-help/repository.js";
import {
  identifyInstallation,
  recordedBuildHelp,
} from "../engine-installation/identity.js";
import { readLlamaHelpEvidence } from "../engine-installation/llama-help.js";
import { comparePackageVersions } from "../envs/package-index.js";
import { isAncestor, localGit, readTags } from "./checkout-sync.js";
import { LLAMA_CPP_SOURCE_ID } from "./registry.js";
import {
  getSourceRepositoryStatus,
  sourceRepositoryPath,
} from "./repository.js";
import { selectLatestStableTag } from "./stable-tag.js";

type Release = HelpReleaseIndex["releases"][number];
async function publishedBlock(path: string, release: Release) {
  const block = normalizeHelpPayload(
    await localGit(
      path,
      "show",
      release.packageCommit + ":source/server-help.generated.md",
    ),
  );
  if (hashHelpBlock(block) !== release.manifest.sourceHash)
    throw new Error("Published source block does not match the release index");
  return block;
}

export async function publisherCoverage(
  path: string,
  index: HelpReleaseIndex,
  component: HelpComponent,
): Promise<PublisherCoverage | null> {
  const llama = component === "llama.cpp";
  const valid = (v: string) =>
    llama ? /^b\d+$/.test(v) : !!selectLatestStableTag([v]);
  const order = (a: string, b: string) =>
    llama
      ? Number(a.slice(1)) - Number(b.slice(1))
      : comparePackageVersions(a, b);
  const releases = index.releases
    .filter(
      (r) =>
        r.manifest.reader <= HELP_READER &&
        r.manifest.distribution === component &&
        r.manifest.target.version &&
        valid(r.manifest.target.version),
    )
    .sort(
      (a, b) =>
        order(b.manifest.target.version!, a.manifest.target.version!) ||
        b.manifest.revision - a.manifest.revision,
    );
  const latest = releases[0];
  if (!latest) return null;
  const { manifest } = latest;
  const result: PublisherCoverage = {
    version: manifest.target.version!,
    revision: manifest.revision,
    sourceCommit: manifest.sourceCommit,
    edition: latest.id,
    latestTag: null,
    gaps: [],
    conflicts: [],
    comparedCommit: null,
    commitsSince: null,
    sameBlock: null,
    missingRows: null,
    diff: null,
  };
  const source = await getSourceRepositoryStatus(
    llama ? LLAMA_CPP_SOURCE_ID : component,
  );
  if (!source.valid || source.activeOperation || !source.currentCommit)
    return result;
  const repo = source.repoPath;
  const tags = await readTags(repo);
  const names = [...tags.keys()].filter(valid).sort(order);
  result.latestTag = names.at(-1) ?? null;
  result.comparedCommit = source.currentCommit;
  const first = releases.at(-1)!.manifest.target.version!;
  for (const tag of names) {
    if (order(tag, first) < 0) continue;
    const matches = releases.filter(
      (r) => order(r.manifest.target.version!, tag) === 0,
    );
    if (!matches.length) {
      if (!llama) result.gaps.push(tag);
    } else if (
      matches.some(
        (r) =>
          r.manifest.sourceCommit !== tags.get(tag) ||
          (r.manifest.target.commit &&
            r.manifest.target.commit !== tags.get(tag)),
      )
    )
      result.conflicts.push(tag);
  }
  if (!llama) return result;
  const commit = source.currentCommit;
  const evidence = await readLlamaHelpEvidence(repo, commit);
  if (!evidence)
    throw new Error(
      "Cannot read the generated help table and parser from the engine commit",
    );
  const stored = await publishedBlock(path, latest);
  result.sameBlock = evidence.sourceHash === manifest.sourceHash;
  result.missingRows = evidence.missingRows;
  if (!result.sameBlock) {
    const current = extractGeneratedHelpBlock(
      await localGit(repo, "show", commit + ":tools/server/README.md"),
    );
    result.diff = changedHelpLines(stored, current).slice(0, 65536);
  }
  if (
    [...tags.values()].includes(manifest.sourceCommit) &&
    (await isAncestor(repo, manifest.sourceCommit, commit))
  ) {
    result.commitsSince = Number(
      await localGit(
        repo,
        "rev-list",
        "--count",
        manifest.sourceCommit + ".." + commit,
      ),
    );
  }
  return result;
}

export async function probePublisher(
  path: string,
  release: Release,
  refId: string,
): Promise<PublisherProbe> {
  const launcher = new HelpRepository()
    .launchers("llama.cpp")
    .find((entry) => entry.refId === refId);
  if (!launcher) throw new Error("Select a registered llama.cpp launcher");
  const block = await publishedBlock(path, release);
  const identity = await identifyInstallation(launcher.kind, launcher.path);
  const evidence =
    recordedBuildHelp(identity) ??
    (identity.commit && !identity.dirty
      ? await readLlamaHelpEvidence(
          sourceRepositoryPath(LLAMA_CPP_SOURCE_ID),
          identity.commit,
        )
      : null);
  const catalog = await getArgumentCatalogAsync(launcher.path, {
    parserId: "llama-help",
    refresh: true,
  });
  if (
    !identity.fingerprint ||
    identity.fingerprint !==
      (await identifyInstallation(launcher.kind, launcher.path)).fingerprint
  )
    throw new Error("Launcher changed during comparison");
  return {
    commit: identity.commit,
    sameBlock: evidence
      ? evidence.sourceHash === release.manifest.sourceHash
      : null,
    cli: compareLlamaOptions(llamaReferenceOptions(block), catalog),
  };
}
