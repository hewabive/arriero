import {
  helpRepositories,
  helpRepositoryKey,
  matchingHelpPins,
  type HelpComponent,
  type HelpCopy,
  type HelpEdition,
  type HelpRepositorySpec,
  type HelpSettings,
  type HelpTransition,
  type HelpTransitionCheck,
} from "@arriero/core";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allowedHelpPath, localEdition } from "../engine-help/editions.js";
import { editionProvenance } from "../engine-help/provenance.js";
import {
  StaleHelpError,
  type HelpRepository,
} from "../engine-help/repository.js";
import { logger } from "../logger.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { withGitStage } from "./git.js";
import {
  assertReviewed,
  missingBindings,
  readIndex,
  tag,
} from "./publication.js";
import { helpSettings } from "./repository.js";

type Equivalent = HelpTransition["equivalent"];
type Installation = HelpTransition["installations"][number];

function sameEdition(bundled: HelpEdition, candidate: HelpEdition) {
  return (
    canonicalJsonDigest({
      ...candidate.manifest,
      extractorRevision: bundled.manifest.extractorRevision,
    }) === bundled.id
  );
}

function localEquivalent(
  root: string,
  copies: HelpCopy[],
  bundled: HelpEdition,
  repository: HelpRepositorySpec,
): Equivalent {
  const candidates = copies.flatMap(
    ({ id, provider, manifest, repository: recorded }) =>
      provider === "local" &&
      manifest &&
      recorded?.series &&
      canonicalJsonDigest(recorded) === canonicalJsonDigest(repository) &&
      sameEdition(bundled, { id, manifest })
        ? [{ id, manifest }]
        : [],
  );
  if (candidates.length > 1) return { status: "ambiguous" };
  const candidate = candidates[0];
  if (!candidate) return { status: "unchecked" };
  try {
    const recorded = editionProvenance(root, candidate.id);
    if (
      !recorded ||
      typeof recorded.packageCommit !== "string" ||
      !/^[0-9a-f]{40}$/.test(recorded.packageCommit) ||
      canonicalJsonDigest(recorded.repository) !==
        canonicalJsonDigest(repository)
    )
      return { status: "unverified" };
    const release = { ...candidate, packageCommit: recorded.packageCommit };
    const missing = missingBindings(
      root,
      recorded.repository.origin,
      repository.series?.id,
      release,
    );
    return missing.length
      ? { status: "unverified" }
      : { status: "local", release };
  } catch (err) {
    logger.warn(
      { err, id: candidate.id },
      "Cannot verify local edition provenance",
    );
    return { status: "unverified" };
  }
}

async function verifyEquivalent(
  root: string,
  settings: HelpSettings,
  bundled: HelpEdition,
  repository: HelpRepositorySpec,
  copies: HelpCopy[],
  signal: AbortSignal,
): Promise<Equivalent> {
  const { origin } = repository;
  const { component } = bundled.manifest;
  return withGitStage<Equivalent>(
    tmpdir(),
    origin,
    signal,
    async (git, stage) => {
      const { index, series } = await readIndex(git, stage, origin, component);
      assertReviewed(settings, repository, { origin, series });
      const matches = index.releases.filter((entry) =>
        sameEdition(bundled, entry),
      );
      if (matches.length > 1) return { status: "ambiguous" };
      const release = matches[0];
      if (!release) return { status: "not-found" };
      missingBindings(root, origin, series?.id, release);
      const { id, packageCommit } = release;
      const actual = await git.fetch(tag(id));
      if (actual !== packageCommit)
        throw new Error("Missing or moved component tag");
      await git.materialize(
        actual,
        join(stage, "editions", id),
        (path, directory) => allowedHelpPath(component, path, directory),
      );
      const validated = localEdition(component, stage, id);
      if (!validated || !sameEdition(bundled, validated))
        throw new Error("Invalid staged edition");
      const local = localEquivalent(root, copies, bundled, repository);
      if (
        local.status === "ambiguous" ||
        (local.status === "local" && local.release.id !== id)
      )
        return { status: "ambiguous" };
      if (copies.some((copy) => copy.provider === "local" && copy.id === id)) {
        if (
          local.status === "local" &&
          local.release.id === id &&
          local.release.packageCommit === packageCommit
        )
          return local;
        return { status: "unverified" };
      }
      return { status: "remote", release };
    },
  );
}

export async function previewTransition(
  help: HelpRepository,
  component: HelpComponent,
  signal: AbortSignal,
  check?: HelpTransitionCheck,
): Promise<HelpTransition> {
  const settings = helpSettings(component);
  const { enabled, pins } = settings;
  const revision = canonicalJsonDigest(settings);
  const { copies, ids, invalidSelections, invalidBundle } =
    help.inventory(component);
  const snapshot = copies.find((copy) => copy.provider === "bundled");
  const bundled = snapshot?.manifest
    ? { id: snapshot.id, manifest: snapshot.manifest }
    : null;
  const selected = helpRepositories(settings).find(
    (r) => r.origin === settings.origin && r.enabled !== false,
  );
  const repository =
    selected?.series && /^ru(?:-|$)/i.test(selected.series.locale)
      ? { origin: selected.origin, series: selected.series }
      : null;

  if (
    check &&
    (!enabled ||
      !repository ||
      check.revision !== revision ||
      check.bundled !== bundled?.id)
  )
    throw new StaleHelpError();

  const root = join(help.runtime, component);
  let equivalent: Equivalent;
  if (!enabled) equivalent = { status: "disabled" };
  else if (!bundled) equivalent = { status: "no-bundle" };
  else if (!repository) equivalent = { status: "no-source" };
  else if (check)
    equivalent = await verifyEquivalent(
      root,
      settings,
      bundled,
      repository,
      copies,
      signal,
    );
  else equivalent = localEquivalent(root, copies, bundled, repository);

  if (bundled && !ids.has(bundled.id)) ids.set(bundled.id, []);
  const local = new Map(
    copies
      .filter((copy) => copy.provider === "local")
      .map((copy) => [copy.id, copy]),
  );
  const references = Array.from(
    ids,
    ([id, uses]): HelpTransition["references"][number] => {
      const copy = local.get(id);
      return {
        id,
        uses,
        availability: copy
          ? copy.manifest
            ? "local"
            : "invalid"
          : id === bundled?.id
            ? "bundled"
            : "missing",
      };
    },
  );

  const installations = await mapWithConcurrency(
    help.launchers(component),
    3,
    async (entry): Promise<Installation> => {
      signal.throwIfAborted();
      const row: Installation = {
        ...entry,
        version: null,
        current: null,
        selected: null,
        previous: null,
        pins: [],
        reason: "unavailable",
      };
      try {
        const state = help.savedSelection(entry.kind, entry.path);
        row.selected = state.active;
        row.previous = state.previous;
        if (!enabled || !state.enabled) return { ...row, reason: "disabled" };
        const inspected = await help.inspectLauncher(entry);
        if (!inspected) return row;
        const { identity, context } = inspected;
        return {
          ...row,
          version: identity.version ?? identity.commit,
          reason: context.reason,
          current: context.edition,
          pins: matchingHelpPins(
            settings,
            identity,
            selected ? helpRepositoryKey(selected) : undefined,
          ).map((pin) => pin.edition),
        };
      } catch (err) {
        logger.warn(
          { err, component, refId: entry.refId },
          "Cannot inspect installation for help transition",
        );
        return row;
      }
    },
  );
  signal.throwIfAborted();
  if (revision !== canonicalJsonDigest(helpSettings(component)))
    throw new StaleHelpError();
  return {
    component,
    revision,
    enabled,
    bundled,
    invalidBundle,
    invalidSelections,
    repository,
    equivalent,
    references,
    pins,
    installations,
  };
}
