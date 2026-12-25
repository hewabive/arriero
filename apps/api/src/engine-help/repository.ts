import {
  HelpEditionIdSchema,
  helpComponent,
  pathCatalogBinaryEngineKind,
  proposeHelpEdition,
  type ArgumentCatalog,
  type ArgumentOption,
  type EngineInstallationIdentity,
  type HelpComponent,
  type HelpContext,
  type HelpSelectionChange,
  type HelpTarget,
  type LlamaArgumentEngineeringDoc,
} from "@arriero/core";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

import { llamaReferenceOptions } from "../arguments/catalog.js";
import { config } from "../config.js";
import { identifyInstallation } from "../engine-installation/identity.js";
import { runtimeFingerprint } from "../engine-installation/runtime-files.js";
import { logger } from "../logger.js";
import { getPathCatalogEntry } from "../path-catalog/repository.js";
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
  active: HelpEditionIdSchema.nullable(),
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
      ...(summary
        ? { helpRu: summary, helpRuSource: "registry" as const }
        : {}),
    };
  });
}

export class HelpRepository {
  constructor(
    private readonly runtime = join(config.runtimeDir, "engine-help"),
    private readonly contentRoot = join(config.rootDir, "content"),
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

  private checkedTarget(target: HelpTarget, component: HelpComponent) {
    const path = targetPath(target, component);
    if (!this.state(this.statePath(component, target.kind, path)).enabled)
      throw new StaleHelpError();
    return path;
  }

  private edition(component: HelpComponent, id: string | null) {
    if (id && checkedDirectory(this.runtime)) {
      const local = localEdition(component, join(this.runtime, component), id);
      if (local) return local;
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

  private resolve(
    component: HelpComponent,
    target: HelpTarget | null,
    identity: EngineInstallationIdentity,
    state: State,
  ): Resolution {
    if (!state.enabled) return selection(component, target, "disabled");
    if (
      identity.dirty ||
      identity.evidence === "unknown" ||
      !identity.fingerprint
    )
      return selection(component, target, identity.dirty ? "dirty" : "unknown");
    const content = this.edition(component, state.active);
    if (!content) return selection(component, target, "missing");
    const proposal = proposeHelpEdition(identity, [content]);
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
    const { target } = input;
    const component = helpComponent(target.kind);
    const path = targetPath(target, component);
    const identity = await identifyInstallation(target.kind, path);
    if (
      identity.fingerprint !== target.fingerprint ||
      targetPath(target, component) !== path
    )
      throw new StaleHelpError();
    const statePath = this.statePath(component, target.kind, path);
    const current = this.state(statePath);
    const next = { ...current };
    if (input.action === "select" || input.action === "rollback") {
      const id = input.action === "select" ? input.edition : current.previous;
      if (!id) throw new Error("No previous help edition");
      const candidate = this.pinned(component, id);
      if (!candidate || !proposeHelpEdition(identity, [candidate], id).edition)
        throw new Error("Incompatible help edition");
      if (id !== current.active) {
        const active =
          current.active ?? this.initialEdition(component, target, identity);
        next.previous = active === id ? null : active;
        next.active = id;
      }
    } else next.enabled = input.action === "enable";
    const result = this.resolve(component, target, identity, next);
    if (targetPath(target, component) !== path) throw new StaleHelpError();
    atomicWriteFile(statePath, JSON.stringify(next) + "\n");
    return result.context;
  }

  async reference(
    component: HelpComponent,
    id: string | null,
    target: HelpTarget | null,
  ): Promise<ArgumentCatalog> {
    const path = target ? this.checkedTarget(target, component) : null;
    const identity =
      target && path ? await identifyInstallation(target.kind, path) : null;
    if (target && target.fingerprint !== identity?.fingerprint)
      throw new StaleHelpError();
    const content = this.pinned(component, id);
    if (!content && component !== "llama.cpp")
      throw new Error("Help reference is unavailable");
    const proposal =
      content && identity ? proposeHelpEdition(identity, [content]) : null;
    const reason = proposal?.reason ?? (content ? "manual" : "missing");
    const { context } = selection(component, target, reason, content);
    return {
      engineeringHelp: context,
      binaryPath:
        content?.provider === "local"
          ? join(this.runtime, component, "editions", content.id)
          : this.contentRoot,
      generatedAt: content?.updatedAt ?? new Date().toISOString(),
      source: {
        kind: "reference",
        command: ["arriero", "argument-reference", component],
        hash: content?.id ?? "",
        binarySize: 0,
        binaryModifiedAt: content?.updatedAt ?? new Date().toISOString(),
      },
      cache: { hit: true, refreshed: false, stale: false },
      options: content
        ? attach(content.options, content)
        : llamaReferenceOptions(),
    };
  }

  article(
    component: HelpComponent,
    id: string | null,
    target: HelpTarget | null,
    name: string,
  ): LlamaArgumentEngineeringDoc {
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
