import { z } from "zod";

import { BackgroundJobStatusSchema } from "./jobs.js";

export const AppRunModeSchema = z.enum(["serve", "dev", "unknown"]);

export const AppVersionSchema = z.object({
  commit: z.string().nullable(),
  shortCommit: z.string().nullable(),
  committedAt: z.string().nullable(),
  branch: z.string().nullable(),
  dirty: z.boolean(),
  isGitRepo: z.boolean(),
  mode: AppRunModeSchema,
  supervised: z.boolean(),
  canUpdate: z.boolean(),
  updateBlockedReason: z.string().nullable(),
  behindCount: z.number().int().nullable(),
  upstreamCommit: z.string().nullable(),
  updateAvailable: z.boolean(),
  lastCheckedAt: z.string().nullable(),
  bootId: z.string().optional(),
  confirmedCommit: z.string().nullable().optional(),
  updateAdvice: z.string().nullable().optional(),
  startedAt: z.string().nullable().default(null),
  builtCommit: z.string().nullable().default(null),
  runningCommit: z.string().nullable().default(null),
  buildPending: z.boolean().nullable().default(null),
  restartPending: z.boolean().nullable().default(null),
});

export const AppRestartResultSchema = z.object({
  restarting: z.boolean(),
  startedAt: z.string().nullable(),
});

export const UpdateJobStatusSchema = BackgroundJobStatusSchema;
export const UpdateJobStepNameSchema = z.enum([
  "snapshot",
  "git-pull",
  "install",
  "build",
  "restart",
]);
export const UpdateJobStepStatusSchema = z.enum([
  "pending",
  "running",
  "succeeded",
  "failed",
  "skipped",
]);

export const UpdateJobStepSchema = z.object({
  name: UpdateJobStepNameSchema,
  status: UpdateJobStepStatusSchema,
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
});

export const UpdateJobSchema = z.object({
  id: z.string(),
  status: UpdateJobStatusSchema,
  steps: z.array(UpdateJobStepSchema),
  currentStep: UpdateJobStepNameSchema.nullable(),
  fromCommit: z.string().nullable(),
  fromBoot: z.string().optional(),
  toCommit: z.string().nullable(),
  willRestart: z.boolean(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  logPath: z.string(),
  error: z.string().nullable(),
});

export const UpdateJobStartSchema = z.object({
  restart: z.boolean().default(true),
});

export const UpdateOperationSchema = UpdateJobStartSchema.extend({
  from: z.string().regex(/^[0-9a-f]{40}$/),
  target: z.string().regex(/^[0-9a-f]{40}$/),
  boot: z.string().uuid(),
}).strict();
export type UpdateOperation = z.infer<typeof UpdateOperationSchema>;

export const UpdatePreparationRequestSchema = UpdateOperationSchema.omit({
  restart: true,
})
  .extend({ offline: z.boolean().default(false) })
  .strict();
export type UpdatePreparationRequest = z.infer<
  typeof UpdatePreparationRequestSchema
>;

export const UpdatePreparationSchema = z.object({
  id: z.string(),
  status: BackgroundJobStatusSchema,
  from: z.string(),
  target: z.string(),
  offline: z.boolean(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  step: z.string().nullable(),
  phase: z.enum([
    "planning",
    "checkout",
    "install",
    "build",
    "verify",
    "prepared",
  ]),
  directory: z.string().nullable(),
});
export type UpdatePreparation = z.infer<typeof UpdatePreparationSchema>;

export const UpdatePlanSchema = z.object({
  from: z.string(),
  target: z.string(),
  boot: z.string(),
  steps: z.array(
    z.object({
      commit: z.string(),
      enter: z.number(),
      leave: z.number(),
      writes: z.enum(["none", "state"]),
    }),
  ),
  automatic: z.boolean(),
});

export function updateRequest(
  version: AppVersion | null,
  target = version?.upstreamCommit,
): UpdateOperation {
  if (
    !version?.bootId ||
    !version.commit ||
    version.commit !== version.confirmedCommit ||
    !target ||
    target === version.commit
  )
    throw new Error("Check the running build and upstream before updating");
  return {
    from: version.commit,
    boot: version.bootId,
    target,
    restart: version.supervised,
  };
}

export function updateApplied(
  job: UpdateJob | null,
  version: AppVersion | null,
): boolean {
  return Boolean(
    job?.willRestart &&
    job.status === "running" &&
    job.fromBoot &&
    job.toCommit &&
    version?.bootId &&
    version.bootId !== job.fromBoot &&
    version.commit === job.toCommit &&
    version.confirmedCommit === job.toCommit,
  );
}

export const UpdateLogTailSchema = z.object({
  jobId: z.string(),
  logPath: z.string().nullable(),
  lines: z.array(z.string()),
  truncated: z.boolean(),
});

export const UpdateUpstreamSchema = z.object({
  commit: z.string(),
  shortCommit: z.string(),
  committedAt: z.string().nullable(),
  ref: z.string().nullable(),
  lastCheckedAt: z.string(),
});

export const UpdateFleetNodeSchema = z.object({
  nodeId: z.string(),
  nodeName: z.string(),
  self: z.boolean(),
  baseUrl: z.string().nullable(),
  ok: z.boolean(),
  error: z.string().nullable(),
  version: AppVersionSchema.nullable(),
  outdated: z.boolean(),
  behindCount: z.number().int().nullable(),
});

export const UpdateFleetSchema = z.object({
  upstream: UpdateUpstreamSchema.nullable(),
  nodes: z.array(UpdateFleetNodeSchema),
});

export type AppRunMode = z.infer<typeof AppRunModeSchema>;
export type AppVersion = z.infer<typeof AppVersionSchema>;
export type AppRestartResult = z.infer<typeof AppRestartResultSchema>;
export type UpdateJobStatus = z.infer<typeof UpdateJobStatusSchema>;
export type UpdateJobStepName = z.infer<typeof UpdateJobStepNameSchema>;
export type UpdateJobStepStatus = z.infer<typeof UpdateJobStepStatusSchema>;
export type UpdateJobStep = z.infer<typeof UpdateJobStepSchema>;
export type UpdateJob = z.infer<typeof UpdateJobSchema>;
export type UpdateJobStart = z.infer<typeof UpdateJobStartSchema>;
export type UpdateLogTail = z.infer<typeof UpdateLogTailSchema>;
export type UpdateUpstream = z.infer<typeof UpdateUpstreamSchema>;
export type UpdateFleetNode = z.infer<typeof UpdateFleetNodeSchema>;
export type UpdateFleet = z.infer<typeof UpdateFleetSchema>;
