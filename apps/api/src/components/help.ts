import {
  HelpComponentSchema,
  HELP_PROTOCOL,
  HelpSeriesSchema,
  helpRepositories,
  helpRepositoryKey,
  type HelpRepositorySpec,
  HelpEditionIdSchema,
  helpComponent,
  pathCatalogBinaryEngineKind,
  type HelpInstallation,
  type HelpComparisonRequest,
  HelpReviewSchema,
  HelpReleaseIndexSchema,
  discoverHelpEdition,
  type HelpComponent,
  type HelpTarget,
  type HelpOperation,
  type HelpReview,
  type HelpStatus,
} from "@arriero/core";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { rm } from "node:fs/promises";

import { config } from "../config.js";
import {
  allowedHelpPath,
  checkedDirectory,
  localEdition,
} from "../engine-help/editions.js";
import { HelpRepository, StaleHelpError } from "../engine-help/repository.js";
import {
  recordEditionOrigin,
  editionOrigin,
} from "../engine-help/provenance.js";
import { logger } from "../logger.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { stagingPrefix, withGitStage, type GitDataSource } from "./git.js";
import { listPathCatalogEntries } from "../path-catalog/repository.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { runtimeFingerprint } from "../engine-installation/runtime-files.js";
import { ConfigBusyError } from "../config-git/state.js";
import { withComponentLock } from "./lock.js";
import { helpPin, helpSettings } from "./repository.js";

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

function sourceRoot(runtime: string, component: HelpComponent) {
  const root = join(runtime, component);
  if (checkedDirectory(runtime)) checkedDirectory(root);
  return root;
}

function configured(snapshot: Snapshot, key?: string) {
  const { settings } = snapshot;
  if (!settings.origin)
    throw new Error("No Git origin configured for this component");
  const repository = helpRepositories(settings).find((item) =>
    key ? helpRepositoryKey(item) === key : item.origin === settings.origin,
  );
  if (!repository || repository.enabled === false)
    throw new Error("No configured help repository for this check");
  return repository;
}

function assertReviewed(
  settings: Snapshot["settings"],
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

function reviewedRelease(
  root: string,
  snapshot: Snapshot,
  operation: Pick<HelpComparisonRequest, "review" | "edition"> & {
    target: HelpTarget;
  },
) {
  const { expected, settings, identity } = snapshot;
  const { target } = operation;
  const review = cachedReview(root, target);
  const release = review?.release;
  if (
    !review ||
    review.expected !== expected ||
    canonicalJsonDigest(review) !== operation.review
  )
    throw new StaleHelpError();
  const repository = review.repository ?? configured(snapshot);
  const key = helpRepositoryKey(repository);
  const selected = configured(
    snapshot,
    settings.repositories ? key : undefined,
  );
  assertReviewed(settings, selected, repository);
  const { origin } = repository;
  const pin = helpPin(settings, identity, key);
  if (
    !release ||
    release.id !== operation.edition ||
    canonicalJsonDigest(release.manifest) !== release.id
  )
    throw new StaleHelpError();
  const proposal = discoverHelpEdition(
    identity,
    [release],
    pin,
    settings.policy,
  );
  if (!proposal.edition || proposal.reason !== review.reason)
    throw new StaleHelpError();
  return {
    review,
    release,
    origin,
    key,
    standalone: proposal.reason === "base" || proposal.reason === "earlier",
  };
}

function bindRelease(root: string, origin: string, review: HelpReview) {
  const release = review.release;
  if (!release) return;
  const dir = ensureDirectory(join(root, "bindings"));
  const series = review.repository?.series;
  const keys = [
    { origin, id: release.id },
    ...(series ? [{ series: series.id, id: release.id }] : []),
  ];
  const missing: string[] = [];
  for (const key of keys) {
    const file = join(dir, canonicalJsonDigest(key) + ".json");
    const previous = readJson(file);
    if (previous === null) missing.push(file);
    else if (previous !== release.packageCommit)
      throw new Error("A previously checked tag moved");
  }
  for (const file of missing)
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

  inspectRepository(
    component: HelpComponent,
    origin: string,
    signal: AbortSignal,
  ) {
    return withComponentLock(component, async () => {
      if (!helpSettings(component).enabled)
        throw new ConfigBusyError("Help is disabled");
      const root = ensureDirectory(sourceRoot(this.help.runtime, component));
      return withGitStage(root, origin, signal, async (git) => {
        const { series } = await readIndex(git, root, origin, component);
        return { origin, series };
      });
    });
  }

  copies(component: HelpComponent) {
    return this.help.copies(component);
  }

  async installations(component: HelpComponent) {
    const entries = listPathCatalogEntries("binary").flatMap(
      ({ id: refId, name, path, engineKind }) => {
        const kind = pathCatalogBinaryEngineKind({ path, engineKind });
        if (kind === "rpc-worker" || helpComponent(kind) !== component)
          return [];
        return [{ refId, name, path, kind }];
      },
    );
    return mapWithConcurrency(
      entries,
      3,
      async (entry): Promise<HelpInstallation> => {
        const { refId, kind, path } = entry;
        const item: HelpInstallation = {
          ...entry,
          identity: null,
          enabled: false,
          expected: null,
          status: null,
          lastCheckedAt: null,
          error: null,
        };
        if (!helpSettings(component).enabled) return item;
        try {
          const fingerprint = runtimeFingerprint(
            resolve(path),
            component !== "llama.cpp",
          );
          if (!fingerprint) return { ...item, error: "Launcher unavailable" };
          const target = { refId, kind, fingerprint };
          const snapshot = await this.help.inspect(target);
          const root = sourceRoot(this.help.runtime, component);
          const check = cachedReview(root, target);
          return {
            ...entry,
            identity: snapshot.identity,
            enabled: snapshot.state.enabled,
            expected: snapshot.expected,
            lastCheckedAt: check?.checkedAt ?? null,
            status: status(root, snapshot, check),
            error: null,
          };
        } catch (err) {
          logger.warn(
            { err, component, refId },
            "Cannot inspect help installation",
          );
          return {
            ...item,
            error:
              err instanceof Error ? err.message : "Installation unavailable",
          };
        }
      },
    );
  }

  remove(component: HelpComponent, edition: string) {
    const id = HelpEditionIdSchema.parse(edition);
    return withComponentLock(component, async () => {
      if (!helpSettings(component).enabled)
        throw new ConfigBusyError("Help is disabled");
      const root = sourceRoot(this.help.runtime, component);
      const directory = join(root, "editions", id);
      const { ids, invalid } = this.help.protection(component);
      if (invalid || ids.has(id))
        throw new ConfigBusyError(
          "The edition is protected by a selection or pin",
        );
      if (
        !checkedDirectory(join(root, "editions")) ||
        !checkedDirectory(directory)
      )
        throw new StaleHelpError();
      const stage = mkdtempSync(join(root, stagingPrefix));
      try {
        const provenance = join(root, "provenance");
        const hasProvenance = checkedDirectory(provenance);
        renameSync(directory, join(stage, id));
        if (hasProvenance)
          rmSync(join(provenance, id + ".json"), { force: true });
      } finally {
        await rm(stage, { recursive: true, force: true }).catch((err) =>
          logger.warn({ err, stage }, "Edition cleanup deferred to restart"),
        );
      }
      return id;
    });
  }

  async status(target: HelpTarget) {
    const snapshot = await this.help.inspect(target);
    const root = sourceRoot(this.help.runtime, snapshot.component);
    return status(root, snapshot, cachedReview(root, target));
  }

  async compare(request: HelpComparisonRequest) {
    return this.compareSnapshot(
      request,
      await this.help.inspect(request.target),
    );
  }

  private async compareSnapshot(
    request: HelpComparisonRequest,
    snapshot: Snapshot,
  ) {
    const { target, review, edition } = request;
    const { settings, identity } = snapshot;
    if (
      snapshot.expected !== request.expected ||
      !snapshot.state.enabled ||
      !settings.enabled
    )
      throw new StaleHelpError();
    const root = sourceRoot(this.help.runtime, "llama.cpp");
    const recorded = editionOrigin(root, edition);
    const key = recorded ? helpRepositoryKey(recorded) : undefined;
    const paused = helpRepositories(settings).some(
      (item) => helpRepositoryKey(item) === key && item.enabled === false,
    );
    let allowed = !settings.origin && !paused;
    if (review) {
      const verified = reviewedRelease(root, snapshot, request);
      if (key !== verified.key) throw new StaleHelpError();
      allowed = verified.standalone;
    }
    const pin = helpPin(settings, identity, key);
    const comparison = await this.help.compare(
      request,
      identity,
      allowed && !pin && snapshot.context.edition !== edition,
    );
    const next = await this.help.inspect(target);
    if (next.expected !== request.expected) throw new StaleHelpError();
    return comparison;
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
    if (!settings.enabled || !snapshot.state.enabled)
      throw new Error("Help is disabled");
    const root = ensureDirectory(sourceRoot(this.help.runtime, component));
    signal.throwIfAborted();

    if (operation.action === "reuse") {
      const { edition, review, approval } = operation;
      log("Rechecking the selected build and its CLI");
      if (expected !== operation.expected) throw new StaleHelpError();
      const compared = await this.compareSnapshot(
        { target: operation.target, expected, edition, review },
        snapshot,
      );
      if (!compared.approval || compared.approval !== approval)
        throw new StaleHelpError();
      const context = await this.help.activate(
        target,
        edition,
        expected,
        signal,
        approval,
      );
      log("Saved local reference for this build");
      return {
        context,
        previous:
          snapshot.state.active === edition
            ? snapshot.state.previous
            : (snapshot.state.active ?? snapshot.context.edition),
        review: null,
        check: null,
        downloaded: context.provider === "local",
      };
    }

    if (operation.action === "check") {
      const selected = configured(snapshot, operation.source);
      const { origin } = selected;
      return withGitStage(root, origin, signal, async (git) => {
        log("Fetching the release index");
        const { indexCommit, index, series } = await readIndex(
          git,
          root,
          origin,
          component,
        );
        const repository = { origin, series };
        assertReviewed(settings, selected, repository);
        const pin = helpPin(settings, identity, helpRepositoryKey(repository));
        const { edition: release, reason } = discoverHelpEdition(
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
          repository,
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

    const { review, release, origin, key, standalone } = reviewedRelease(
      root,
      snapshot,
      operation,
    );
    if (standalone && operation.action === "activate")
      throw new Error(
        "This standalone reference needs a separate local comparison",
      );
    const { id, packageCommit } = release;
    bindRelease(root, origin, review);
    const recorded = editionOrigin(root, id);
    if (recorded?.series && helpRepositoryKey(recorded) !== key)
      throw new Error("Edition already belongs to another collection");
    if (operation.action === "activate") {
      log("Verifying the local edition and installation");
      const before = status(root, snapshot, review);
      if (!before.downloaded)
        throw new Error("Download the reviewed edition first");
      recordEditionOrigin(root, review);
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
      recordEditionOrigin(root, review);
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
