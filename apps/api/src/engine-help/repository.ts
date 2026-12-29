import {
  HelpEditionIdSchema,
  helpComponent,
  helpRepositoryKey,
  pathCatalogBinaryEngineKind,
  proposeHelpEdition,
  type ArgumentCatalog,
  type ArgumentOption,
  type EngineInstallationIdentity,
  type HelpComponent,
  type HelpComparisonRequest,
  type HelpContext,
  type HelpCopy,
  type HelpSelectionChange,
  type HelpTarget,
  type LlamaArgumentEngineeringDoc,
} from "@arriero/core";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

import { helpSettings, helpPin } from "../components/repository.js";
import { withComponentLock } from "../components/lock.js";
import { editionOrigin } from "./provenance.js";
import {
  compareInstallation,
  currentApproval,
  localReference,
} from "./comparison.js";
import { newId } from "../utils/id.js";
import { vllmFallbackArgumentOptions } from "../arguments/vllm-fallback.js";
import { sglangFallbackArgumentOptions } from "../arguments/sglang-fallback.js";
import { llamaReferenceOptions } from "../arguments/catalog.js";
import { config } from "../config.js";
import { identifyInstallation } from "../engine-installation/identity.js";
import { runtimeFingerprint } from "../engine-installation/runtime-files.js";
import { logger } from "../logger.js";
import {
  getPathCatalogEntry,
  listPathCatalogEntries,
} from "../path-catalog/repository.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import {
  bundledEdition,
  checkedDirectory,
  localEdition,
  type EditionContent,
} from "./editions.js";

const stateSchema = z.strictObject({
  schema: z.literal(1),
  enabled: z.boolean(),
  generation: z.string().optional(),
  active: HelpEditionIdSchema.nullable(),
  cpuBase: z.literal(true).optional(),
  previous: HelpEditionIdSchema.nullable(),
});
type State = z.infer<typeof stateSchema>;
type Resolution = { content: EditionContent | null; context: HelpContext };

export class StaleHelpError extends Error {
  constructor() {
    super(
      "The installation or help edition has changed. Refresh the argument catalog.",
    );
  }
}

function selection(
  component: HelpComponent,
  target: HelpTarget | null,
  reason: HelpContext["reason"],
  content: EditionContent | null = null,
): Resolution {
  return {
    content,
    context: {
      component,
      target,
      reason,
      edition: content?.id ?? null,
      ...(content?.series ? { series: content.series } : {}),
      provider: content?.provider ?? null,
      revision: content?.manifest.revision ?? null,
      version: content?.manifest.target.version ?? null,
    },
  };
}

function targetPath(target: HelpTarget, component: HelpComponent) {
  const entry = getPathCatalogEntry(target.refId);
  if (
    !entry ||
    entry.kind !== "binary" ||
    pathCatalogBinaryEngineKind(entry) !== target.kind ||
    component !== helpComponent(target.kind) ||
    runtimeFingerprint(resolve(entry.path), component !== "llama.cpp") !==
      target.fingerprint
  )
    throw new StaleHelpError();
  return resolve(entry.path);
}

function articleIndex(content: EditionContent) {
  const byName = new Map(content.articles);
  for (const option of content.options) {
    const doc = content.articles.get(option.primaryName);
    if (doc)
      for (const alias of option.names)
        if (!byName.has(alias)) byName.set(alias, doc);
  }
  return byName;
}

function attach(options: ArgumentOption[], content: EditionContent) {
  const byName = articleIndex(content);
  return options.map((option) => {
    const article =
      byName.get(option.primaryName) ??
      option.names.map((name) => byName.get(name)).find(Boolean);
    if (!article) return option;
    const { path, summary, updatedAt } = article;
    return {
      ...option,
      doc: {
        exists: true,
        path,
        summary,
        updatedAt,
        primaryName: article.primaryName,
      },
    };
  });
}

function baseReference(component: HelpComponent) {
  if (component === "vllm") return vllmFallbackArgumentOptions();
  if (component === "sglang") return sglangFallbackArgumentOptions();
  return llamaReferenceOptions();
}

export class HelpRepository {
  constructor(
    readonly runtime = join(config.runtimeDir, "engine-help"),
    private readonly contentRoot = join(config.releaseRoot, "content"),
  ) {}

  private statePath(
    component: HelpComponent,
    kind: HelpTarget["kind"],
    path: string,
  ) {
    const key = canonicalJsonDigest({ kind, path: resolve(path) });
    const root = join(this.runtime, component);
    const selections = join(root, "selections");
    if (checkedDirectory(this.runtime) && checkedDirectory(root))
      checkedDirectory(selections);
    return join(selections, `${key}.json`);
  }

  private state(path: string): State {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat)
      return { schema: 1, enabled: true, active: null, previous: null };
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096)
      throw new Error("Invalid help selection");
    return stateSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  }

  launchers(component: HelpComponent) {
    return listPathCatalogEntries("binary").flatMap(
      ({ id: refId, name, path, engineKind }) => {
        const kind = pathCatalogBinaryEngineKind({ path, engineKind });
        if (kind === "rpc-worker" || helpComponent(kind) !== component)
          return [];
        return [{ refId, name, path, kind }];
      },
    );
  }

  savedSelection(kind: HelpTarget["kind"], path: string) {
    return this.state(this.statePath(helpComponent(kind), kind, path));
  }

  async inspectLauncher({
    kind,
    refId,
    path,
  }: {
    kind: HelpTarget["kind"];
    refId: string;
    path: string;
  }) {
    const fingerprint = runtimeFingerprint(
      resolve(path),
      kind !== "llama-server",
    );
    if (!fingerprint) return null;
    return this.inspect({ refId, kind, fingerprint });
  }

  protection(component: HelpComponent) {
    const ids = new Map<string, HelpCopy["protectedBy"]>();
    const mark = (id: string, reason: HelpCopy["protectedBy"][number]) => {
      const reasons = ids.get(id) ?? [];
      if (!reasons.includes(reason)) reasons.push(reason);
      ids.set(id, reasons);
    };
    for (const pin of helpSettings(component).pins) mark(pin.edition, "pin");
    let invalid = false;
    checkedDirectory(this.runtime);
    checkedDirectory(join(this.runtime, component));
    const selections = join(this.runtime, component, "selections");
    if (checkedDirectory(selections)) {
      for (const file of readdirSync(selections)) {
        if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
        try {
          const { active, previous } = this.state(join(selections, file));
          if (active) mark(active, "active");
          if (previous) mark(previous, "previous");
        } catch (err) {
          invalid = true;
          logger.warn({ err, component, file }, "Invalid local help selection");
        }
      }
    }
    return { ids, invalid };
  }

  copies(component: HelpComponent): HelpCopy[] {
    if (!helpSettings(component).enabled) return [];
    return this.inventory(component).copies;
  }

  inventory(component: HelpComponent) {
    const { ids, invalid } = this.protection(component);
    const copies: HelpCopy[] = [];
    let invalidBundle = false;
    try {
      const bundled = bundledEdition(component, this.contentRoot);
      if (bundled)
        copies.push({
          id: bundled.id,
          manifest: bundled.manifest,
          provider: "bundled",
          protectedBy: ids.get(bundled.id) ?? [],
        });
    } catch (err) {
      invalidBundle = true;
      logger.warn({ err, component }, "Cannot list bundled help");
    }
    const root = join(this.runtime, component);
    const editions = join(root, "editions");
    if (checkedDirectory(editions)) {
      for (const id of readdirSync(editions).sort()) {
        if (!HelpEditionIdSchema.safeParse(id).success) continue;
        let manifest = null;
        let repository;
        try {
          repository = editionOrigin(root, id);
          manifest = localEdition(component, root, id)?.manifest ?? null;
        } catch (err) {
          logger.warn(
            { err, component, id },
            "Invalid downloaded help edition",
          );
        }
        const protectedBy = [...(ids.get(id) ?? [])];
        if (invalid) protectedBy.push("invalid-selection");
        copies.push({
          id,
          manifest,
          provider: "local",
          protectedBy,
          ...(repository ? { repository } : {}),
        });
      }
    }
    return { copies, invalidBundle, ids, invalidSelections: invalid };
  }

  reconcile(component: HelpComponent) {
    if (!helpSettings(component).enabled) return;
    const { ids } = this.protection(component);
    for (const id of ids.keys()) {
      try {
        if (!this.edition(component, id))
          logger.warn(
            { component, id },
            "Referenced help edition is unavailable",
          );
      } catch (err) {
        logger.warn({ err, component, id }, "Invalid referenced help edition");
      }
    }
  }

  private checkedTarget(target: HelpTarget, component: HelpComponent) {
    const path = targetPath(target, component);
    if (!this.state(this.statePath(component, target.kind, path)).enabled)
      throw new StaleHelpError();
    return path;
  }

  private edition(component: HelpComponent, id: string | null) {
    if (id && checkedDirectory(this.runtime)) {
      const local = localEdition(component, join(this.runtime, component), id);
      if (local) {
        const series = editionOrigin(join(this.runtime, component), id)?.series;
        return series ? { ...local, series } : local;
      }
    }
    const bundled = bundledEdition(component, this.contentRoot);
    return !id || bundled?.id === id ? bundled : null;
  }

  private pinned(component: HelpComponent, id: string | null) {
    try {
      const content = this.edition(component, id);
      if (id && !content) throw new StaleHelpError();
      return content;
    } catch (err) {
      if (id) throw new StaleHelpError();
      throw err;
    }
  }

  private approvalPath(identity: EngineInstallationIdentity, edition: string) {
    const dir = join(this.runtime, "llama.cpp", "observations");
    checkedDirectory(this.runtime);
    checkedDirectory(join(this.runtime, "llama.cpp"));
    checkedDirectory(dir);
    return join(
      dir,
      canonicalJsonDigest({ path: identity.entrypoint, edition }) + ".json",
    );
  }

  private approved(
    identity: EngineInstallationIdentity,
    content: EditionContent,
    catalog?: ArgumentCatalog,
  ) {
    const settings = helpSettings("llama.cpp");
    const repository = editionOrigin(
      join(this.runtime, "llama.cpp"),
      content.id,
    );
    const pin = helpPin(
      settings,
      identity,
      repository ? helpRepositoryKey(repository) : undefined,
    );
    if (!localReference(identity, content, settings, pin)) return false;
    const file = this.approvalPath(identity, content.id);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 128) return false;
    const approval = currentApproval(identity, content.id, catalog);
    return (
      !!approval &&
      readFileSync(file, "utf8").trim() === JSON.stringify(approval)
    );
  }

  async compare(
    request: HelpComparisonRequest,
    identity: EngineInstallationIdentity,
    allowReuse: boolean,
  ) {
    const content = this.pinned("llama.cpp", request.edition);
    if (!content) throw new StaleHelpError();
    const comparison = await compareInstallation(
      request,
      identity,
      content,
      allowReuse &&
        localReference(identity, content, helpSettings("llama.cpp"), null),
    );
    this.pinned("llama.cpp", request.edition);
    return comparison;
  }

  private resolve(
    component: HelpComponent,
    target: HelpTarget | null,
    identity: EngineInstallationIdentity,
    state: State,
    catalog?: ArgumentCatalog,
  ): Resolution {
    const settings = helpSettings(component);
    if (!state.enabled || !settings.enabled)
      return selection(component, target, "disabled");
    if (
      identity.dirty ||
      identity.evidence === "unknown" ||
      !identity.fingerprint
    )
      return selection(component, target, identity.dirty ? "dirty" : "unknown");
    const content = this.edition(component, state.active);
    if (!content) return selection(component, target, "missing");
    const proposal = proposeHelpEdition(
      identity,
      [content],
      null,
      settings.policy,
    );
    if (proposal.reason === "cpu-base" && !(state.active && state.cpuBase))
      return selection(component, target, "incompatible");
    if (
      component === "llama.cpp" &&
      state.active &&
      proposal.reason === "incompatible" &&
      this.approved(identity, content, catalog)
    )
      return selection(component, target, "observed", content);
    return selection(component, target, proposal.reason, proposal.edition);
  }

  async forInstallation(
    catalog: ArgumentCatalog,
    kind: HelpTarget["kind"],
    refId?: string,
  ): Promise<ArgumentCatalog> {
    const component = helpComponent(kind);
    let target: HelpTarget | null = null;
    try {
      const identity = await identifyInstallation(kind, catalog.binaryPath);
      if (refId && identity.fingerprint) {
        target = { kind, refId, fingerprint: identity.fingerprint };
        if (targetPath(target, component) !== catalog.binaryPath)
          throw new StaleHelpError();
      }
      const state = this.state(
        this.statePath(component, kind, catalog.binaryPath),
      );
      const { content, context } = this.resolve(
        component,
        target,
        identity,
        state,
        catalog,
      );
      return {
        ...catalog,
        engineeringHelp: context,
        options: content ? attach(catalog.options, content) : catalog.options,
      };
    } catch (err) {
      if (err instanceof StaleHelpError) throw err;
      logger.warn({ err, component }, "Engineering help unavailable");
      return {
        ...catalog,
        engineeringHelp: selection(component, target, "invalid").context,
      };
    }
  }

  async inspect(target: HelpTarget) {
    const component = helpComponent(target.kind);
    const path = targetPath(target, component);
    const identity = await identifyInstallation(target.kind, path);
    if (
      identity.fingerprint !== target.fingerprint ||
      targetPath(target, component) !== path
    )
      throw new StaleHelpError();
    const statePath = this.statePath(component, target.kind, path);
    const state = this.state(statePath);
    const settings = helpSettings(component);
    let context: HelpContext;
    try {
      context = this.resolve(component, target, identity, state).context;
    } catch (err) {
      logger.warn({ err, component }, "Selected help is unavailable");
      context = selection(component, target, "invalid").context;
    }
    const expected = canonicalJsonDigest({
      identity,
      target,
      state,
      settings,
      active: context.edition,
    });
    return {
      component,
      target,
      path,
      identity,
      statePath,
      state,
      settings,
      context,
      expected,
    };
  }

  private initialEdition(
    component: HelpComponent,
    target: HelpTarget,
    identity: EngineInstallationIdentity,
  ) {
    try {
      return this.resolve(component, target, identity, {
        schema: 1,
        enabled: true,
        active: null,
        previous: null,
      }).context.edition;
    } catch (err) {
      logger.warn({ err, component }, "Bundled help unavailable for rollback");
      return null;
    }
  }

  async change(input: HelpSelectionChange) {
    return withComponentLock(helpComponent(input.target.kind), () =>
      this.publish(input),
    );
  }

  async activate(
    target: HelpTarget,
    edition: string,
    expected: string,
    signal: AbortSignal,
    approval?: string,
  ) {
    return this.publish(
      { action: "select", target, edition },
      { expected, signal, approval },
    );
  }

  private async publish(
    input: HelpSelectionChange,
    review?: {
      expected: string;
      signal: AbortSignal;
      approval: string | undefined;
    },
  ) {
    const { target } = input;
    const {
      component,
      path,
      identity,
      statePath,
      state: current,
      settings,
      expected,
    } = await this.inspect(target);
    const guard = review?.expected ?? input.expected;
    if (guard && guard !== expected) throw new StaleHelpError();
    if (input.action === "select" && settings.origin && !review)
      throw new Error("Activate a checked edition through the component job");
    const next = { ...current, generation: newId() };
    if (input.action === "select" || input.action === "rollback") {
      const id = input.action === "select" ? input.edition : current.previous;
      if (!id) throw new Error("No previous help edition");
      if (!settings.enabled || !current.enabled)
        throw new Error("Help is disabled");
      const repository = editionOrigin(join(this.runtime, component), id);
      const pin = helpPin(
        settings,
        identity,
        repository
          ? helpRepositoryKey(repository)
          : settings.pins.find((pin) => pin.edition === id)?.source,
      );
      if (pin && pin !== id)
        throw new Error("Selection conflicts with the help pin");
      const candidate = this.pinned(component, id);
      if (!candidate) throw new Error("Incompatible help edition");
      const proposal = proposeHelpEdition(
        identity,
        [candidate],
        id,
        settings.policy,
      );
      if (review?.approval) {
        if (
          component !== "llama.cpp" ||
          !localReference(identity, candidate, settings, pin) ||
          currentApproval(identity, id) !== review.approval
        )
          throw new StaleHelpError();
        review.signal.throwIfAborted();
        atomicWriteFile(
          this.approvalPath(identity, id),
          JSON.stringify(review.approval) + "\n",
        );
      } else if (
        !proposal.edition &&
        !(
          input.action === "rollback" &&
          component === "llama.cpp" &&
          this.approved(identity, candidate)
        )
      )
        throw new Error("Incompatible help edition");
      if (proposal.reason === "cpu-base") next.cpuBase = true;
      else delete next.cpuBase;
      if (id !== current.active) {
        const active =
          current.active ?? this.initialEdition(component, target, identity);
        next.previous = active === id ? null : active;
        next.active = id;
      }
    } else next.enabled = input.action === "enable";
    const result = this.resolve(component, target, identity, next);
    if (review?.approval && result.context.reason !== "observed")
      throw new StaleHelpError();
    if (targetPath(target, component) !== path) throw new StaleHelpError();
    review?.signal.throwIfAborted();
    atomicWriteFile(statePath, JSON.stringify(next) + "\n");
    return result.context;
  }

  standaloneSummary(component: "vllm" | "sglang") {
    const empty = {
      entrypoint: null,
      commit: null,
      updatedAt: null,
      total: null,
      documented: 0,
    };
    if (!helpSettings(component).enabled) return empty;
    try {
      const content = this.pinned(component, null);
      if (!content) return { ...empty, total: baseReference(component).length };
      return {
        entrypoint: content.manifest.entrypoint,
        commit: content.manifest.sourceCommit,
        updatedAt: content.updatedAt,
        total: content.options.length,
        documented: content.articles.size,
      };
    } catch (err) {
      logger.warn({ component, err }, "Standalone reference unavailable");
      return empty;
    }
  }

  async reference(
    component: HelpComponent,
    id: string | null,
    target: HelpTarget | null,
  ): Promise<ArgumentCatalog> {
    const settings = helpSettings(component);
    if (!settings.enabled && (id || target))
      throw new Error("Help is disabled");
    const path = target ? this.checkedTarget(target, component) : null;
    const identity =
      target && path ? await identifyInstallation(target.kind, path) : null;
    if (target && target.fingerprint !== identity?.fingerprint)
      throw new StaleHelpError();
    const content = settings.enabled ? this.pinned(component, id) : null;
    const proposal =
      content && identity
        ? proposeHelpEdition(identity, [content], null, settings.policy)
        : null;
    let reason: HelpContext["reason"] =
      proposal?.reason ??
      (content ? "manual" : settings.enabled ? "missing" : "disabled");
    if (
      component === "llama.cpp" &&
      reason === "incompatible" &&
      target &&
      path &&
      identity &&
      content &&
      this.state(this.statePath(component, target.kind, path)).active ===
        content.id &&
      this.approved(identity, content)
    )
      reason = "observed";
    const { context } = selection(component, target, reason, content);
    return {
      engineeringHelp: context,
      binaryPath:
        content?.provider === "local"
          ? join(this.runtime, component, "editions", content.id)
          : this.contentRoot,
      generatedAt: content?.updatedAt ?? new Date().toISOString(),
      source: {
        kind: content ? "reference" : "fallback",
        command: ["arriero", "argument-reference", component],
        hash: content?.id ?? "",
        binarySize: 0,
        binaryModifiedAt: content?.updatedAt ?? new Date().toISOString(),
      },
      cache: { hit: true, refreshed: false, stale: false },
      options: content
        ? attach(content.options, content)
        : baseReference(component),
    };
  }

  article(
    component: HelpComponent,
    id: string | null,
    target: HelpTarget | null,
    name: string,
  ): LlamaArgumentEngineeringDoc {
    if (!helpSettings(component).enabled) throw new Error("Help is disabled");
    if (target) this.checkedTarget(target, component);
    const content = this.pinned(component, id);
    const article = content ? articleIndex(content).get(name) : null;
    return (
      article ?? {
        primaryName: name,
        exists: false,
        path: "",
        summary: null,
        title: null,
        updatedAt: null,
        frontmatter: {},
        markdown: "",
      }
    );
  }
}
