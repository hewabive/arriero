import { z } from "zod";

import { InstanceKindSchema } from "./instance.js";

export const EngineInstallationIdentitySchema = z.object({
  kind: InstanceKindSchema,
  entrypoint: z.string(),
  distribution: z.enum(["llama.cpp", "vllm", "sglang", "sglang-kt"]).nullable(),
  version: z.string().nullable(),
  commit: z.string().nullable(),
  tag: z.string().nullable(),
  baseRelease: z
    .object({
      tag: z.string().regex(/^b[0-9]+$/),
      commit: z.string().regex(/^[0-9a-f]{40}$/),
      distance: z.int().nonnegative(),
    })
    .optional(),
  dirty: z.boolean().nullable(),
  dependencies: z.record(z.string(), z.string()),
  evidence: z.enum(["build", "version", "environment", "metadata", "unknown"]),
  fingerprint: z.string().nullable(),
});

export type EngineInstallationIdentity = z.infer<
  typeof EngineInstallationIdentitySchema
>;

export function vllmCpuBaseVersion(version: string) {
  return /^(\d+\.\d+\.\d+)\+cpu$/.exec(version)?.[1];
}

export const InstanceInstallationsSchema = z.object({
  selected: EngineInstallationIdentitySchema,
  running: EngineInstallationIdentitySchema.nullable(),
});
export type InstanceInstallations = z.infer<typeof InstanceInstallationsSchema>;
