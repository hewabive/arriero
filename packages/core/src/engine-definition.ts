import { z } from "zod";

const token = z
  .string()
  .min(1)
  .regex(/^[^\0]+$/);
const flag = z.string().regex(/^--?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const definitionId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const httpPath = z
  .string()
  .regex(/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?)?$/);

const optionBase = {
  key: flag,
  label: z.string().trim().min(1),
};
const optionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...optionBase,
    type: z.literal("flag"),
    default: z.boolean().optional(),
  }),
  z.strictObject({
    ...optionBase,
    type: z.literal("text"),
    default: token.optional(),
  }),
  z.strictObject({
    ...optionBase,
    type: z.literal("integer"),
    min: z.int().optional(),
    max: z.int().optional(),
    default: z.int().optional(),
  }),
  z.strictObject({
    ...optionBase,
    type: z.literal("select"),
    values: z.array(token).min(1),
    default: token.optional(),
  }),
]);

export type EngineOption = z.infer<typeof optionSchema>;

export function engineOptionProblem(
  option: EngineOption,
  value: unknown,
): string | null {
  if (value === undefined || value === null) return null;
  switch (option.type) {
    case "flag":
      return typeof value === "boolean" ? null : "expected a boolean";
    case "text":
      return typeof value === "string" && value.length > 0
        ? null
        : "expected text";
    case "select":
      return typeof value === "string" && option.values.includes(value)
        ? null
        : "expected one of " + option.values.join(", ");
    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value))
        return "expected an integer";
      if (option.min !== undefined && value < option.min)
        return "minimum is " + option.min;
      if (option.max !== undefined && value > option.max)
        return "maximum is " + option.max;
      return null;
    }
  }
}

export const EngineHealthSchema = z
  .strictObject({
    path: httpPath.default("/health"),
    readyField: z
      .string()
      .regex(/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)*$/)
      .optional(),
    readyValue: z.union([z.boolean(), z.string(), z.number()]).optional(),
    timeoutMs: z.int().min(100).max(60000).default(3000),
    startupTimeoutSeconds: z.int().min(1).max(3600).default(300),
  })
  .refine(
    (h) => h.readyField !== undefined || h.readyValue === undefined,
    "readyValue requires readyField",
  );

export const EngineDefinitionSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: definitionId,
    name: z.string().trim().min(1).max(100),
    adapter: z.literal("openai-server").default("openai-server"),
    inputs: z
      .array(
        z.strictObject({
          role: definitionId.refine(
            (key) => !Object.hasOwn(Object.prototype, key),
          ),
          label: token,
          required: z.boolean().default(true),
          argument: flag.optional(),
        }),
      )
      .max(32)
      .optional(),
    launch: z
      .strictObject({
        prefix: z.array(token).default([]),
        arguments: z
          .enum(["flag-map", "argparse-flags"])
          .default("argparse-flags"),
      })
      .prefault({}),
    http: z
      .strictObject({
        hostFlag: flag.default("--host"),
        portFlag: flag.default("--port"),
        defaultPort: z.int().min(1).max(65535).default(8000),
      })
      .prefault({}),
    model: z
      .discriminatedUnion("source", [
        z.strictObject({ source: z.literal("none") }),
        z.strictObject({ source: z.literal("positional") }),
        z.strictObject({
          source: z.enum(["argument", "config-file"]),
          argument: flag,
        }),
      ])
      .default({ source: "none" }),
    health: EngineHealthSchema.prefault({}),
    concurrencyLimit: z.int().positive().optional(),
    options: z.array(optionSchema).default([]),
  })
  .superRefine((d, ctx) => {
    const keys = [
      d.http.hostFlag,
      d.http.portFlag,
      ...("argument" in d.model ? [d.model.argument] : []),
      ...(d.inputs ?? []).flatMap((input) =>
        input.argument ? [input.argument] : [],
      ),
      ...d.options.map((o) => o.key),
    ];
    if (
      d.inputs &&
      new Set(d.inputs.map((i) => i.role)).size !== d.inputs.length
    )
      ctx.addIssue({ code: "custom", message: "Input roles must be distinct" });
    const reserved = new Set(["--host", "--port"]);
    if (
      new Set(keys).size !== keys.length ||
      keys.slice(2).some((k) => reserved.has(k)) ||
      d.http.hostFlag === "--port" ||
      d.http.portFlag === "--host"
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Network, model and option flags must be distinct",
      });
    }
    for (const key of keys) reserved.add(key);
    if (
      d.launch.prefix.some((t) => t === "--" || reserved.has(t.split("=")[0]!))
    )
      ctx.addIssue({
        code: "custom",
        message: "Launch prefix contains a managed flag",
      });
    d.options.forEach((opt, i) => {
      const problem = engineOptionProblem(opt, opt.default);
      if (problem)
        ctx.addIssue({
          code: "custom",
          path: ["options", i, "default"],
          message: problem,
        });
      if (
        opt.type === "integer" &&
        opt.min !== undefined &&
        opt.max !== undefined &&
        opt.min > opt.max
      )
        ctx.addIssue({
          code: "custom",
          path: ["options", i],
          message: "Minimum exceeds maximum",
        });
    });
  });

export type EngineDefinition = z.infer<typeof EngineDefinitionSchema>;

export const genericOpenAiEngine = EngineDefinitionSchema.parse({
  schemaVersion: 1,
  id: "generic",
  name: "Generic OpenAI server",
});

export const OpenAiEngineConfigSchema = z.strictObject({
  type: z.literal("openai-server"),
  definitionId: definitionId.default("generic"),
  model: token.optional(),
  assets: z.record(definitionId, z.array(token).min(1).max(256)).optional(),
  servedModelName: token.optional(),
});
