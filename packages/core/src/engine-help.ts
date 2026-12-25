import { z } from "zod";

import type { EngineInstallationIdentity } from "./engine-installation.js";

export const HELP_READER = 1;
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

export const HelpTargetSchema = z.strictObject({
  kind: z.enum(["llama-server", "sglang", "vllm", "ktransformers"]),
  refId: z.string().min(1),
  fingerprint: HelpEditionIdSchema,
});
export type HelpTarget = z.infer<typeof HelpTargetSchema>;
export const HelpContextSchema = z.object({
  component: HelpComponentSchema,
  target: HelpTargetSchema.nullable(),
  edition: HelpEditionIdSchema.nullable(),
  revision: z.int().positive().nullable(),
  version: z.string().nullable(),
  provider: z.enum(["bundled", "local"]).nullable(),
  reason: z.enum([
    "exact",
    "compatible",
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
  for (const reason of ["exact", "compatible"] as const) {
    const eligible = candidates.filter(({ manifest: m }) =>
      reason === "exact"
        ? matches(m.target, identity)
        : m.compatible.some((t) => matches(t, identity)),
    );
    if (!eligible.length) continue;
    const targets = eligible.flatMap((e) =>
      reason === "exact"
        ? [e.manifest.target]
        : e.manifest.compatible.filter((t) => matches(t, identity)),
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
  return {
    edition: null,
    reason: pin
      ? "unavailable-pin"
      : editions.length
        ? "incompatible"
        : "missing",
  };
}

export const HelpSelectionChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("select"),
    target: HelpTargetSchema,
    edition: HelpEditionIdSchema,
  }),
  z.strictObject({
    action: z.enum(["rollback", "disable", "enable"]),
    target: HelpTargetSchema,
  }),
]);
export type HelpSelectionChange = z.infer<typeof HelpSelectionChangeSchema>;
