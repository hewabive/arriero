import {
  HelpComponentSchema,
  HelpReviewSchema,
  HelpReleaseIndexSchema,
  proposeHelpEdition,
  type HelpComponent,
  type HelpTarget,
  type HelpOperation,
  type HelpReview,
  type HelpStatus,
} from "@arriero/core";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import { config } from "../config.js";
import {
  allowedHelpPath,
  checkedDirectory,
  localEdition,
} from "../engine-help/editions.js";
import { HelpRepository, StaleHelpError } from "../engine-help/repository.js";
import { logger } from "../logger.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { stagingPrefix, withGitStage, type GitDataSource } from "./git.js";
import { helpPin } from "./repository.js";

type Snapshot = Awaited<ReturnType<HelpRepository["inspect"]>>;
type Log = (message: string) => void;

function ensureDirectory(path: string) {
  if (!checkedDirectory(path)) mkdirSync(path, { recursive: true });
  return path;
}

function readJson(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
    throw new Error("Invalid local component record");
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function reviewPath(root: string, target: HelpTarget) {
  const key = canonicalJsonDigest({ kind: target.kind, refId: target.refId });
  const dir = join(root, "checks");
  checkedDirectory(dir);
  return join(dir, `${key}.json`);
}

function cachedReview(root: string, target: HelpTarget) {
  const data = readJson(reviewPath(root, target));
  return data ? HelpReviewSchema.parse(data) : null;
}

function tag(id: string) {
  return "refs/tags/help/" + id;
}

function validateIndex(raw: unknown, component: HelpComponent) {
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

async function readIndex(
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
      "index" in cached
    ) {
      return { indexCommit, index: validateIndex(cached.index, component) };
    }
  } catch (err) {
    logger.warn(
      { err, component },
      "Ignoring an unreadable release index cache",
    );
  }
  if ((await git.fetch(ref)) !== indexCommit)
    throw new Error("Release index changed during the check");
  const index = validateIndex(await git.readIndex(indexCommit), component);
  atomicWriteFile(path, JSON.stringify({ commit: indexCommit, index }) + "\n");
  return { indexCommit, index };
}

function sourceRoot(runtime: string, component: HelpComponent) {
  const root = join(runtime, component);
  if (checkedDirectory(runtime)) checkedDirectory(root);
  return root;
}

function ready(snapshot: Snapshot) {
  const { settings, state } = snapshot;
  if (!settings.enabled || !state.enabled) throw new Error("Help is disabled");
  if (!settings.origin)
    throw new Error("No Git origin configured for this component");
  return settings.origin;
}

function bindRelease(root: string, origin: string, review: HelpReview) {
  const release = review.release;
  if (!release) return;
  const dir = ensureDirectory(join(root, "bindings"));
  const file = join(
    dir,
    canonicalJsonDigest({ origin, id: release.id }) + ".json",
  );
  const previous = readJson(file);
  if (previous !== null && previous !== release.packageCommit)
    throw new Error("A previously checked tag moved");
  if (previous === null)
    atomicWriteFile(file, JSON.stringify(release.packageCommit) + "\n");
}

function status(
  root: string,
  snapshot: Snapshot,
  check: HelpReview | null,
): HelpStatus {
  const { component, context, expected, state } = snapshot;
  const current = check?.expected === expected ? check : null;
  const id = current?.release?.id;
  return {
    context,
    previous: state.previous,
    check: current,
    review: current ? canonicalJsonDigest(current) : null,
    downloaded: id
      ? !!localEdition(component, root, id)
      : context.provider === "local",
  };
}

export class HelpDelivery {
  constructor(private readonly help = new HelpRepository()) {}

  async status(target: HelpTarget) {
    const snapshot = await this.help.inspect(target);
    const root = sourceRoot(this.help.runtime, snapshot.component);
    return status(root, snapshot, cachedReview(root, target));
  }

  private async recheck(
    target: HelpTarget,
    snapshot: Snapshot,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const next = await this.help.inspect(target);
    if (next.expected !== snapshot.expected) throw new StaleHelpError();
    signal.throwIfAborted();
  }

  async run(
    operation: HelpOperation,
    signal: AbortSignal,
    log: Log,
  ): Promise<HelpStatus> {
    const { target } = operation;
    signal.throwIfAborted();
    const snapshot = await this.help.inspect(target);
    const { identity, settings, expected, component } = snapshot;
    const origin = ready(snapshot);
    const root = ensureDirectory(sourceRoot(this.help.runtime, component));
    const pin = helpPin(settings, identity);
    signal.throwIfAborted();

    if (operation.action === "check") {
      return withGitStage(root, origin, signal, async (git) => {
        log("Fetching the release index");
        const { indexCommit, index } = await readIndex(
          git,
          root,
          origin,
          component,
        );
        const { edition: release, reason } = proposeHelpEdition(
          identity,
          index.releases,
          pin,
          settings.policy,
        );
        if (release) {
          log("Verifying the immutable release tag");
          if (
            (await git.remoteCommit(tag(release.id))) !== release.packageCommit
          )
            throw new Error("Missing or moved component tag");
        }
        const check: HelpReview = {
          schema: 1,
          target,
          expected,
          indexCommit,
          checkedAt: new Date().toISOString(),
          release,
          reason,
        };
        await this.recheck(target, snapshot, signal);
        const result = status(root, snapshot, check);
        bindRelease(root, origin, check);
        atomicWriteFile(reviewPath(root, target), JSON.stringify(check) + "\n");
        log(`Check complete (${reason})`);
        return result;
      });
    }

    const review = cachedReview(root, target);
    const release = review?.release;
    if (
      !review ||
      !release ||
      review.expected !== expected ||
      canonicalJsonDigest(review) !== operation.review ||
      release.id !== operation.edition ||
      canonicalJsonDigest(release.manifest) !== release.id ||
      !proposeHelpEdition(identity, [release], pin, settings.policy).edition
    )
      throw new StaleHelpError();
    const { id, packageCommit } = release;
    bindRelease(root, origin, review);
    if (operation.action === "activate") {
      log("Verifying the local edition and installation");
      const before = status(root, snapshot, review);
      if (!before.downloaded)
        throw new Error("Download the reviewed edition first");
      const context = await this.help.activate(target, id, expected, signal);
      log("Selection saved");
      const previous = snapshot.state.active ?? snapshot.context.edition;
      return {
        context,
        previous: previous === id ? before.previous : previous,
        check: null,
        review: null,
        downloaded: true,
      };
    }

    return withGitStage(root, origin, signal, async (git, stage) => {
      log("Fetching the reviewed release tag");
      const actual = await git.fetch(tag(id));
      if (actual !== packageCommit)
        throw new Error("The release tag moved after the check");
      const editions = ensureDirectory(join(root, "editions"));
      const destination = join(editions, id);
      if (!localEdition(component, root, id)) {
        log("Validating the data tree and payload");
        const staged = join(stage, "editions", id);
        await git.materialize(actual, staged, (path, directory) =>
          allowedHelpPath(component, path, directory),
        );
        if (!localEdition(component, stage, id))
          throw new Error("Invalid staged edition");
        await this.recheck(target, snapshot, signal);
        if (checkedDirectory(destination))
          throw new Error("Destination changed during download");
        renameSync(staged, destination);
      } else await this.recheck(target, snapshot, signal);
      log("Edition available locally");
      return {
        context: snapshot.context,
        previous: snapshot.state.previous,
        check: review,
        review: operation.review,
        downloaded: true,
      };
    });
  }
}

export function reconcileComponents(
  runtime = join(config.runtimeDir, "engine-help"),
) {
  let removed = 0;
  const repository = new HelpRepository(runtime);
  for (const component of HelpComponentSchema.options) {
    try {
      const root = sourceRoot(runtime, component);
      if (!checkedDirectory(root)) continue;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (
          !entry.isDirectory() ||
          !entry.name.startsWith(stagingPrefix) ||
          !/^[a-zA-Z0-9]{6}$/.test(entry.name.slice(stagingPrefix.length))
        )
          continue;
        rmSync(join(root, entry.name), { recursive: true, force: true });
        removed++;
      }
      repository.reconcile(component);
    } catch (err) {
      logger.warn({ err, component }, "Component recovery failed");
    }
  }
  return removed;
}
