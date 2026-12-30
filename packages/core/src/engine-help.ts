import { z } from "zod";

import { BackgroundJobStatusSchema } from "./jobs.js";
import {
  EngineInstallationIdentitySchema,
  vllmCpuBaseVersion,
  type EngineInstallationIdentity,
} from "./engine-installation.js";

export const HELP_READER = 1;
export const HELP_PROTOCOL = 1;
export const HelpComponentSchema = z.enum(["llama.cpp", "vllm", "sglang"]);
export type HelpComponent = z.infer<typeof HelpComponentSchema>;
export const HelpEditionIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const version = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,99}$/);
const targetSchema = z
  .strictObject({
    version: version.optional(),
    commit: commit.optional(),
    kernelVersion: version.optional(),
  })
  .refine(
    (t) => !!(t.version || t.commit),
    "A target requires a version or commit",
  );

export const HelpManifestSchema = z
  .strictObject({
    schema: z.literal(1),
    reader: z.int().positive(),
    component: HelpComponentSchema,
    distribution: z.enum(["llama.cpp", "vllm", "sglang", "sglang-kt"]),
    entrypoint: z.enum([
      "llama-server",
      "vllm serve",
      "python -m sglang.launch_server",
    ]),
    target: targetSchema,
    compatible: z.array(targetSchema),
    revision: z.int().positive(),
    sourceCommit: commit,
    extractorRevision: version,
    sourceHash: HelpEditionIdSchema,
    payloadDigest: HelpEditionIdSchema,
  })
  .refine((m) => {
    const kt = m.distribution === "sglang-kt";
    return (
      m.component === (kt ? "sglang" : m.distribution) &&
      m.entrypoint === helpEntrypoint(m.component) &&
      [m.target, ...m.compatible].every((t) =>
        kt ? !!t.kernelVersion : !t.kernelVersion,
      )
    );
  }, "Distribution, component, entrypoint and kernel constraints must agree");
export type HelpManifest = z.infer<typeof HelpManifestSchema>;

const editionSchema = z.strictObject({
  id: HelpEditionIdSchema,
  manifest: HelpManifestSchema,
});
export type HelpEdition = z.infer<typeof editionSchema>;
export const HelpReleaseIndexSchema = z.strictObject({
  schema: z.literal(1),
  releases: z
    .array(editionSchema.extend({ packageCommit: commit }))
    .refine(
      (entries) =>
        new Set(entries.map((entry) => entry.id)).size === entries.length,
      "Duplicate edition ID",
    ),
});
export type HelpReleaseIndex = z.infer<typeof HelpReleaseIndexSchema>;

const helpKind = z.enum(["llama-server", "sglang", "vllm", "ktransformers"]);
export function hasEngineeringHelp(
  kind: string,
): kind is z.infer<typeof helpKind> {
  return helpKind.safeParse(kind).success;
}

export const HelpTargetSchema = z.strictObject({
  kind: helpKind,
  refId: z.string().min(1),
  fingerprint: HelpEditionIdSchema,
});
export type HelpTarget = z.infer<typeof HelpTargetSchema>;
const seriesId = z
  .string()
  .max(160)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/);
const displayText = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !/\p{C}/u.test(value));
export const HelpSeriesSchema = z.strictObject({
  schema: z.literal(1),
  protocol: z.literal(HELP_PROTOCOL),
  id: seriesId,
  component: HelpComponentSchema,
  locale: z
    .string()
    .max(63)
    .refine((value) => {
      try {
        return Intl.getCanonicalLocales(value).length === 1;
      } catch (error) {
        if (error instanceof RangeError) return false;
        throw error;
      }
    }, "Invalid help language tag"),
  publisher: displayText,
  title: displayText,
});
export type HelpSeries = z.infer<typeof HelpSeriesSchema>;

export const HelpContextSchema = z.object({
  series: HelpSeriesSchema.optional(),
  component: HelpComponentSchema,
  target: HelpTargetSchema.nullable(),
  edition: HelpEditionIdSchema.nullable(),
  revision: z.int().positive().nullable(),
  version: z.string().nullable(),
  provider: z.enum(["bundled", "local"]).nullable(),
  reason: z.enum([
    "exact",
    "compatible",
    "cpu-base",
    "observed",
    "unknown",
    "dirty",
    "disabled",
    "missing",
    "incompatible",
    "conflict",
    "unavailable-pin",
    "manual",
    "invalid",
  ]),
});
export type HelpContext = z.infer<typeof HelpContextSchema>;

export function helpEntrypoint(component: HelpComponent) {
  switch (component) {
    case "llama.cpp":
      return "llama-server";
    case "vllm":
      return "vllm serve";
    case "sglang":
      return "python -m sglang.launch_server";
  }
}

export function helpComponent(kind: HelpTarget["kind"]): HelpComponent {
  switch (kind) {
    case "llama-server":
      return "llama.cpp";
    case "vllm":
      return "vllm";
    case "sglang":
    case "ktransformers":
      return "sglang";
  }
}

function matches(
  t: HelpManifest["target"],
  identity: EngineInstallationIdentity,
) {
  if (
    t.kernelVersion !== undefined &&
    t.kernelVersion !== identity.dependencies["kt-kernel"]
  )
    return false;
  if (t.version && identity.version && t.version !== identity.version)
    return false;
  if (t.commit && identity.commit && !t.commit.startsWith(identity.commit))
    return false;
  return !!(
    (t.version && t.version === identity.version) ||
    (t.commit &&
      identity.commit &&
      /^[a-f0-9]{7,40}$/.test(identity.commit) &&
      t.commit.startsWith(identity.commit))
  );
}

type Proposal<T> = { edition: T | null; reason: HelpContext["reason"] };

export function proposeHelpEdition<T extends HelpEdition>(
  identity: EngineInstallationIdentity,
  editions: readonly T[],
  pin?: string | null,
  policy: HelpSettings["policy"] = "compatible",
): Proposal<T> {
  if (identity.dirty) return { edition: null, reason: "dirty" };
  if (
    identity.evidence === "unknown" ||
    !identity.distribution ||
    (!identity.version && !identity.commit)
  )
    return { edition: null, reason: "unknown" };
  const distribution =
    identity.kind === "ktransformers"
      ? "sglang-kt"
      : identity.kind === "llama-server"
        ? "llama.cpp"
        : identity.kind;
  if (distribution !== identity.distribution)
    return { edition: null, reason: "conflict" };
  const candidates = editions.filter(
    ({ id, manifest: m }) =>
      m.reader === HELP_READER &&
      m.distribution === distribution &&
      m.entrypoint === helpEntrypoint(m.component) &&
      (!pin || pin === id),
  );
  if (new Set(candidates.map((e) => e.id)).size !== candidates.length)
    return { edition: null, reason: "conflict" };
  const match = rankHelpEditions(
    candidates,
    (target) => matches(target, identity),
    policy,
    pin ? "unavailable-pin" : editions.length ? "incompatible" : "missing",
  );
  if (
    match.edition ||
    match.reason === "conflict" ||
    policy === "exact" ||
    distribution !== "vllm" ||
    (identity.evidence !== "environment" && identity.evidence !== "metadata") ||
    !identity.version
  )
    return match;
  const version = vllmCpuBaseVersion(identity.version);
  if (!version) return match;
  const base = { ...identity, version };
  const proposal = rankHelpEditions(
    candidates,
    (target) => target.version === version && matches(target, base),
    "exact",
    match.reason,
  );
  return proposal.edition ? { ...proposal, reason: "cpu-base" } : proposal;
}

function rankHelpEditions<T extends HelpEdition>(
  candidates: readonly T[],
  accepts: (target: HelpManifest["target"]) => boolean,
  policy: HelpSettings["policy"],
  fallback: HelpContext["reason"],
): Proposal<T> {
  for (const reason of ["exact", "compatible"] as const) {
    if (reason === "compatible" && policy === "exact") break;
    const eligible = candidates.filter(({ manifest: m }) =>
      reason === "exact" ? accepts(m.target) : m.compatible.some(accepts),
    );
    if (!eligible.length) continue;
    const targets = eligible.flatMap((e) =>
      reason === "exact"
        ? [e.manifest.target]
        : e.manifest.compatible.filter(accepts),
    );
    const commits = new Set(targets.map((t) => t.commit).filter(Boolean));
    const versions = new Set(targets.map((t) => t.version).filter(Boolean));
    if (commits.size > 1 || versions.size > 1)
      return { edition: null, reason: "conflict" };
    const best = eligible.reduce((a, b) =>
      a.manifest.revision >= b.manifest.revision ? a : b,
    );
    if (
      eligible.some(
        (e) => e.manifest.revision === best.manifest.revision && e !== best,
      )
    )
      return { edition: null, reason: "conflict" };
    return { edition: best, reason };
  }
  return { edition: null, reason: fallback };
}

export const HelpSelectionChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("select"),
    expected: HelpEditionIdSchema.optional(),
    target: HelpTargetSchema,
    edition: HelpEditionIdSchema,
  }),
  z.strictObject({
    action: z.enum(["rollback", "disable", "enable"]),
    expected: HelpEditionIdSchema.optional(),
    target: HelpTargetSchema,
  }),
]);
export type HelpSelectionChange = z.infer<typeof HelpSelectionChangeSchema>;

const sourceKey = z.string().min(1).max(2048);
const pinBase = {
  source: sourceKey.optional(),
  distribution: HelpManifestSchema.shape.distribution,
  edition: HelpEditionIdSchema,
};
const helpPin = z.union([
  z.strictObject({ ...pinBase, version }),
  z.strictObject({ ...pinBase, commit }),
]);

const origin = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    if (/[\s?#]/.test(value) || value.startsWith("-")) return false;
    if (/^[\w.-]+@[\w.-]+:[^\s]+$/.test(value)) return true;
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      ["https:", "ssh:", "file:"].includes(url.protocol) &&
      !url.password &&
      (!url.username || url.protocol === "ssh:") &&
      (url.protocol !== "file:" || !url.host)
    );
  }, "Expected a credential-free HTTPS, SSH or local file repository URL");

export const HelpInspectSchema = z.strictObject({ origin });
export const HelpRepositorySchema = z.strictObject({
  origin,
  series: HelpSeriesSchema.nullable(),
});
export type HelpRepositorySpec = z.infer<typeof HelpRepositorySchema>;
export function helpRepositoryKey(repository: HelpRepositorySpec) {
  return repository.series?.id ?? repository.origin;
}

export const HelpSettingsSchema = z
  .strictObject({
    origin: origin.nullable(),
    repositories: z
      .array(HelpRepositorySchema.extend({ enabled: z.boolean().optional() }))
      .max(32)
      .optional(),
    enabled: z.boolean(),
    policy: z.enum(["exact", "compatible"]),
    pins: z.array(helpPin).max(1024),
  })
  .refine(
    ({ repositories, origin }) =>
      !repositories ||
      (new Set(repositories.map(helpRepositoryKey)).size ===
        repositories.length &&
        new Set(repositories.map((r) => r.origin)).size ===
          repositories.length &&
        (origin === null ||
          repositories.some(
            (r) => r.origin === origin && r.enabled !== false,
          ))),
    "Each repository must be unique and the default must be configured and enabled",
  )
  .refine(
    ({ pins }) =>
      new Set(
        pins.map((pin) =>
          JSON.stringify([
            pin.source ?? null,
            pin.distribution,
            "version" in pin ? pin.version : null,
            "commit" in pin ? pin.commit : null,
          ]),
        ),
      ).size === pins.length,
    "Duplicate help pin",
  );

export const HelpSourcesSchema = z
  .partialRecord(HelpComponentSchema, HelpSettingsSchema)
  .refine(
    (sources) =>
      HelpComponentSchema.options.every(
        (component) =>
          sources[component]?.repositories?.every(
            (r) => !r.series || r.series.component === component,
          ) ?? true,
      ),
    "Repository must belong to its component",
  )
  .refine(
    (sources) =>
      HelpComponentSchema.options.every(
        (component) =>
          sources[component]?.pins.every(
            (pin) =>
              (pin.distribution === "sglang-kt"
                ? "sglang"
                : pin.distribution) === component,
          ) ?? true,
      ),
    "Pin must belong to its component",
  );
export type HelpSettings = z.infer<typeof HelpSettingsSchema>;

export function helpRepositories(
  settings: HelpSettings,
): NonNullable<HelpSettings["repositories"]> {
  return (
    settings.repositories ??
    (settings.origin ? [{ origin: settings.origin, series: null }] : [])
  );
}

export const HelpReviewSchema = z.strictObject({
  schema: z.literal(1),
  target: HelpTargetSchema,
  checkedAt: z.iso.datetime(),
  indexCommit: commit,
  repository: HelpRepositorySchema.optional(),
  expected: HelpEditionIdSchema,
  reason: HelpContextSchema.shape.reason.or(z.enum(["base", "earlier"])),
  release: HelpReleaseIndexSchema.shape.releases.element.nullable(),
});
export type HelpReview = z.infer<typeof HelpReviewSchema>;

function referenceBase(identity: EngineInstallationIdentity) {
  const { baseRelease, version, tag, commit } = identity;
  if (
    identity.kind !== "llama-server" ||
    identity.evidence !== "build" ||
    identity.dirty !== false ||
    !commit ||
    !/^[a-f0-9]{40}$/.test(commit)
  )
    return null;
  const exact = tag && /^b[0-9]+$/.test(tag) ? tag : null;
  if (!baseRelease)
    return exact && exact === version ? { tag: exact, commit } : null;
  if (baseRelease.distance === 0)
    return commit === baseRelease.commit &&
      version === baseRelease.tag &&
      (!exact || exact === baseRelease.tag)
      ? baseRelease
      : null;
  return !exact && commit !== baseRelease.commit && version !== baseRelease.tag
    ? baseRelease
    : null;
}

export function discoverHelpEdition<T extends HelpEdition>(
  identity: EngineInstallationIdentity,
  editions: readonly T[],
  pin?: string | null,
  policy: HelpSettings["policy"] = "compatible",
): { edition: T | null; reason: HelpReview["reason"] } {
  const match = proposeHelpEdition(identity, editions, pin, policy);
  if (match.reason !== "incompatible" || policy !== "compatible" || pin)
    return match;
  const base = referenceBase(identity);
  if (!base) return match;
  const coversBase = (target: HelpManifest["target"]) =>
    target.version === base.tag && target.commit === base.commit;
  const candidates = editions.filter(
    ({ manifest }) =>
      manifest.reader === HELP_READER &&
      manifest.distribution === "llama.cpp" &&
      manifest.entrypoint === "llama-server",
  );
  for (const { manifest } of candidates) {
    for (const target of [manifest.target, ...manifest.compatible]) {
      if (!target.commit || !target.version) continue;
      if (
        (target.version === base.tag) !== (target.commit === base.commit) ||
        (target.version === identity.version) !==
          (target.commit === identity.commit)
      )
        return { edition: null, reason: "conflict" };
    }
  }
  const reference = rankHelpEditions(
    candidates,
    coversBase,
    policy,
    "incompatible",
  );
  if (reference.edition) return { edition: reference.edition, reason: "base" };
  if (reference.reason === "conflict") return reference;
  const limit = BigInt(base.tag.slice(1));
  let latest = -1n;
  const earlier: T[] = [];
  for (const candidate of candidates) {
    const { target, sourceCommit } = candidate.manifest;
    if (
      !target.version ||
      !/^b[1-9][0-9]*$/.test(target.version) ||
      target.commit !== sourceCommit ||
      target.commit === identity.commit ||
      target.commit === base.commit
    )
      continue;
    const number = BigInt(target.version.slice(1));
    if (number >= limit || number < latest) continue;
    if (number > latest) earlier.length = 0;
    latest = number;
    earlier.push(candidate);
  }
  const prior = rankHelpEditions(earlier, () => true, "exact", "incompatible");
  return prior.edition ? { edition: prior.edition, reason: "earlier" } : prior;
}

export const HelpComparisonRequestSchema = z.strictObject({
  target: HelpTargetSchema.extend({ kind: z.literal("llama-server") }),
  edition: HelpEditionIdSchema,
  expected: HelpEditionIdSchema,
  review: HelpEditionIdSchema.nullable(),
});
export type HelpComparisonRequest = z.infer<typeof HelpComparisonRequestSchema>;

export const LLAMA_HELP_COMPARISON_METHOD = 1;
export const LlamaHelpEvidenceSchema = z.strictObject({
  method: z.literal(LLAMA_HELP_COMPARISON_METHOD),
  commit,
  sourceHash: HelpEditionIdSchema,
  parserHash: HelpEditionIdSchema,
  missingRows: z.int().nonnegative(),
});
export type LlamaHelpEvidence = z.infer<typeof LlamaHelpEvidenceSchema>;

export const HelpComparisonSchema = HelpComparisonRequestSchema.extend({
  method: z.literal(LLAMA_HELP_COMPARISON_METHOD),
  checkedAt: z.iso.datetime(),
  coverage: HelpContextSchema.shape.reason,
  source: z.enum(["build", "git"]).nullable(),
  evidence: LlamaHelpEvidenceSchema.nullable(),
  sameBlock: z.boolean().nullable(),
  cli: z
    .strictObject({
      catalogHash: HelpEditionIdSchema,
      matched: z.int().nonnegative(),
      added: z.array(z.string()),
      absent: z.array(z.string()),
      changed: z.array(
        z.strictObject({ name: z.string(), fields: z.array(z.string()) }),
      ),
    })
    .nullable(),
  approval: HelpEditionIdSchema.nullable(),
});
export type HelpComparison = z.infer<typeof HelpComparisonSchema>;

export const HelpOperationSchema = z.discriminatedUnion("action", [
  HelpComparisonRequestSchema.extend({
    action: z.literal("reuse"),
    approval: HelpEditionIdSchema,
  }),
  z.strictObject({
    action: z.literal("check"),
    target: HelpTargetSchema,
    source: sourceKey.optional(),
  }),
  z.strictObject({
    action: z.enum(["download", "install", "activate"]),
    target: HelpTargetSchema,
    review: HelpEditionIdSchema,
    edition: HelpEditionIdSchema,
  }),
]);
export type HelpOperation = z.infer<typeof HelpOperationSchema>;
export const HelpStatusSchema = z.object({
  context: HelpContextSchema,
  previous: HelpEditionIdSchema.nullable(),
  review: HelpEditionIdSchema.nullable(),
  check: HelpReviewSchema.nullable(),
  downloaded: z.boolean(),
});
export type HelpStatus = z.infer<typeof HelpStatusSchema>;
export const HelpJobSchema = z.object({
  id: z.string(),
  component: HelpComponentSchema,
  operation: HelpOperationSchema,
  status: BackgroundJobStatusSchema,
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  error: z.string().nullable(),
  logLines: z.array(z.string()),
  result: HelpStatusSchema.nullable(),
});
export type HelpJob = z.infer<typeof HelpJobSchema>;

export const HelpSourceSchema = z.object({
  component: HelpComponentSchema,
  settings: HelpSettingsSchema,
  revision: HelpEditionIdSchema,
});
export type HelpSource = z.infer<typeof HelpSourceSchema>;

export const HelpInstallationSchema = z.object({
  refId: z.string(),
  kind: HelpTargetSchema.shape.kind,
  name: z.string(),
  path: z.string(),
  identity: EngineInstallationIdentitySchema.nullable(),
  enabled: z.boolean(),
  expected: HelpEditionIdSchema.nullable(),
  lastCheckedAt: z.iso.datetime().nullable(),
  status: HelpStatusSchema.nullable(),
  error: z.string().nullable(),
});
export type HelpInstallation = z.infer<typeof HelpInstallationSchema>;

export const HelpCopySchema = z.object({
  repository: HelpRepositorySchema.optional(),
  id: HelpEditionIdSchema,
  manifest: HelpManifestSchema.nullable(),
  provider: z.enum(["bundled", "local"]),
  protectedBy: z.array(
    z.enum(["active", "previous", "pin", "invalid-selection"]),
  ),
});
export type HelpCopy = z.infer<typeof HelpCopySchema>;

export const HelpTransitionCheckSchema = z.strictObject({
  revision: HelpEditionIdSchema,
  bundled: HelpEditionIdSchema,
});
export type HelpTransitionCheck = z.infer<typeof HelpTransitionCheckSchema>;

export const HelpTransitionSchema = z.object({
  component: HelpComponentSchema,
  revision: HelpEditionIdSchema,
  enabled: z.boolean(),
  bundled: editionSchema.nullable(),
  invalidBundle: z.boolean(),
  invalidSelections: z.boolean(),
  repository: HelpRepositorySchema.nullable(),
  equivalent: z.discriminatedUnion("status", [
    z.object({
      status: z.enum(["local", "remote"]),
      release: HelpReleaseIndexSchema.shape.releases.element,
    }),
    z.object({
      status: z.enum([
        "disabled",
        "no-bundle",
        "no-source",
        "unchecked",
        "unverified",
        "ambiguous",
        "not-found",
      ]),
    }),
  ]),
  references: z.array(
    z.object({
      id: HelpEditionIdSchema,
      uses: HelpCopySchema.shape.protectedBy,
      availability: z.enum(["local", "bundled", "missing", "invalid"]),
    }),
  ),
  pins: HelpSettingsSchema.shape.pins,
  installations: z.array(
    z.object({
      refId: z.string(),
      name: z.string(),
      path: z.string(),
      kind: HelpTargetSchema.shape.kind,
      version: z.string().nullable(),
      reason: HelpContextSchema.shape.reason.or(z.literal("unavailable")),
      current: HelpEditionIdSchema.nullable(),
      selected: HelpEditionIdSchema.nullable(),
      previous: HelpEditionIdSchema.nullable(),
      pins: z.array(HelpEditionIdSchema),
    }),
  ),
});
export type HelpTransition = z.infer<typeof HelpTransitionSchema>;

export function matchingHelpPins(
  settings: HelpSettings,
  identity: EngineInstallationIdentity,
  source?: string,
) {
  return settings.pins.filter(
    (pin) =>
      (!settings.repositories || pin.source === source) &&
      pin.distribution === identity.distribution &&
      ("version" in pin
        ? pin.version === identity.version
        : !!identity.commit &&
          identity.commit.length >= 7 &&
          pin.commit.startsWith(identity.commit)),
  );
}
