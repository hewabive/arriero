import {
  HELP_PROTOCOL,
  HelpSeriesSchema,
  HelpReleaseIndexSchema,
  type HelpComponent,
  type HelpRepositorySpec,
  type HelpSettings,
  type HelpReview,
} from "@arriero/core";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkedDirectory } from "../engine-help/editions.js";
import { logger } from "../logger.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import type { GitDataSource } from "./git.js";

export function ensureDirectory(path: string) {
  if (!checkedDirectory(path)) mkdirSync(path, { recursive: true });
  return path;
}

export function readJson(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
    throw new Error("Invalid local component record");
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

export function tag(id: string) {
  return "refs/tags/help/" + id;
}

export function validateIndex(raw: unknown, component: HelpComponent) {
  const index = HelpReleaseIndexSchema.parse(raw);
  for (const entry of index.releases) {
    if (
      entry.manifest.component !== component ||
      canonicalJsonDigest(entry.manifest) !== entry.id
    )
      throw new Error("Index entry does not match its component or edition ID");
  }
  return index;
}

function validateSeries(raw: unknown, component: HelpComponent) {
  if (raw === null) return null;
  const parsed = HelpSeriesSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `Invalid series.json or unsupported help protocol. This reader supports protocol ${HELP_PROTOCOL}.`,
    );
  if (parsed.data.component !== component)
    throw new Error("This help repository belongs to another engine");
  return parsed.data;
}

export async function readIndex(
  git: GitDataSource,
  root: string,
  origin: string,
  component: HelpComponent,
) {
  const ref = "refs/heads/main";
  const indexCommit = await git.remoteCommit(ref);
  if (!indexCommit || !/^[0-9a-f]{40}$/.test(indexCommit))
    throw new Error("Missing release index branch");
  const dir = ensureDirectory(join(root, "indexes"));
  const path = join(dir, canonicalJsonDigest({ origin }) + ".json");
  try {
    const cached = readJson(path);
    if (
      cached &&
      typeof cached === "object" &&
      "commit" in cached &&
      cached.commit === indexCommit &&
      "index" in cached &&
      "series" in cached
    ) {
      return {
        indexCommit,
        index: validateIndex(cached.index, component),
        series: validateSeries(cached.series, component),
      };
    }
  } catch (err) {
    logger.warn(
      { err, component },
      "Ignoring an unreadable release index cache",
    );
  }
  if ((await git.fetch(ref)) !== indexCommit)
    throw new Error("Release index changed during the check");
  const raw = await git.readIndex(indexCommit);
  const series = validateSeries(raw.series, component);
  const index = validateIndex(raw.index, component);
  atomicWriteFile(
    path,
    JSON.stringify({ commit: indexCommit, index, series }) + "\n",
  );
  return { indexCommit, index, series };
}

export function assertReviewed(
  settings: HelpSettings,
  configured: HelpRepositorySpec,
  actual: HelpRepositorySpec,
) {
  if (
    configured.origin !== actual.origin ||
    (settings.repositories &&
      canonicalJsonDigest(configured.series) !==
        canonicalJsonDigest(actual.series))
  )
    throw new Error("Repository descriptor changed. Review this source again.");
}

export function missingBindings(
  root: string,
  origin: string,
  series: string | undefined,
  release: { id: string; packageCommit: string },
) {
  const dir = join(root, "bindings");
  checkedDirectory(dir);
  const keys = [
    { origin, id: release.id },
    ...(series ? [{ series, id: release.id }] : []),
  ];
  const missing: string[] = [];
  for (const key of keys) {
    const file = join(dir, canonicalJsonDigest(key) + ".json");
    const previous = readJson(file);
    if (previous === null) missing.push(file);
    else if (previous !== release.packageCommit)
      throw new Error("A previously checked tag moved");
  }

  return missing;
}

export function bindRelease(root: string, origin: string, review: HelpReview) {
  const release = review.release;
  if (!release) return;
  const missing = missingBindings(
    root,
    origin,
    review.repository?.series?.id,
    release,
  );
  ensureDirectory(join(root, "bindings"));
  for (const file of missing)
    atomicWriteFile(file, JSON.stringify(release.packageCommit) + "\n");
}
