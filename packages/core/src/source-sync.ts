import { z } from "zod";
import {
  HelpComponentSchema,
  HelpSeriesSchema,
  HelpComparisonSchema,
} from "./engine-help.js";
import {
  SourceRepositoryIdSchema,
  SourceRepositorySpecSchema,
} from "./sources.js";

const directory = SourceRepositoryIdSchema.regex(
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
).refine((s) => s.toLowerCase() !== "worktrees");
const origin = SourceRepositorySpecSchema.shape.originUrl;
export const SourcePublisherSchema = z.object({
  directory,
  origin,
  series: HelpSeriesSchema,
});
export type SourcePublisher = z.infer<typeof SourcePublisherSchema>;
export const SourcePublishersSchema = z
  .array(SourcePublisherSchema)
  .max(32)
  .refine(
    (items) =>
      new Set(items.map((i) => i.directory.toLowerCase())).size ===
        items.length &&
      new Set(items.map((i) => i.series.id)).size === items.length,
    "Publisher directory and series must be unique",
  );

export const SourceBatchRequestSchema = z.union([
  z
    .strictObject({
      action: z.enum(["check", "sync"]),
      sourceId: SourceRepositoryIdSchema.optional(),
      directory: directory.optional(),
    })
    .refine((i) => !(i.sourceId && i.directory)),
  z.strictObject({
    action: z.enum(["clone", "register"]),
    component: HelpComponentSchema,
    origin,
    directory,
  }),
  z.strictObject({
    action: z.literal("forget"),
    directory,
    seriesId: HelpSeriesSchema.shape.id,
  }),
]);
export type SourceBatchRequest = z.infer<typeof SourceBatchRequestSchema>;

export const SourceBatchItemSchema = z.object({
  sourceId: z.string(),
  directory: z.string().nullable(),
  status: z.enum([
    "queued",
    "running",
    "succeeded",
    "skipped",
    "failed",
    "canceled",
  ]),
  message: z.string(),
  before: z.string().nullable(),
  after: z.string().nullable(),
  remote: z
    .object({
      ref: z.string(),
      commit: z.string(),
      newTags: z.number(),
      localTags: z.number(),
      differentTags: z.number(),
      relation: z.enum([
        "same",
        "different",
        "ahead",
        "behind",
        "diverged",
        "detached",
        "unknown",
      ]),
    })
    .nullable(),
});
export type SourceBatchItem = z.infer<typeof SourceBatchItemSchema>;
export const SourceBatchSchema = z.object({
  status: z.enum(["running", "succeeded", "failed", "canceled"]),
  error: z.string().nullable(),
  id: z.string(),
  action: z.enum(["check", "sync", "clone", "register", "forget"]),
  items: z.array(SourceBatchItemSchema),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  cancelRequested: z.boolean(),
});
export type SourceBatch = z.infer<typeof SourceBatchSchema>;

export const PublisherCoverageSchema = z.object({
  version: z.string(),
  revision: z.number(),
  edition: z.string(),
  sourceCommit: z.string(),
  latestTag: z.string().nullable(),
  gaps: z.array(z.string()),
  conflicts: z.array(z.string()),
  comparedCommit: z.string().nullable(),
  commitsSince: z.number().nullable(),
  sameBlock: z.boolean().nullable(),
  missingRows: z.number().nullable(),
  diff: z.string().nullable(),
});
export type PublisherCoverage = z.infer<typeof PublisherCoverageSchema>;
export const SourcePublisherStatusSchema = SourcePublisherSchema.extend({
  repoPath: z.string(),
  registered: z.boolean(),
  state: z.enum(["missing", "ready", "dirty", "invalid"]),
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  error: z.string().nullable(),
  coverage: PublisherCoverageSchema.nullable(),
  coverageError: z.string().nullable(),
});
export type SourcePublisherStatus = z.infer<typeof SourcePublisherStatusSchema>;
export const PublisherProbeRequestSchema = z.strictObject({
  directory,
  edition: z.string().regex(/^[a-f0-9]{64}$/),
  refId: z.string().min(1),
});
export type PublisherProbeRequest = z.infer<typeof PublisherProbeRequestSchema>;
export const PublisherProbeSchema = z.object({
  commit: z.string().nullable(),
  sameBlock: z.boolean().nullable(),
  cli: HelpComparisonSchema.shape.cli,
});
export type PublisherProbe = z.infer<typeof PublisherProbeSchema>;
