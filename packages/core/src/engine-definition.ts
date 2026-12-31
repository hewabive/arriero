import { z } from "zod";

import type { InstanceArgs } from "./instance.js";

export const ENGINE_DEFINITION_ID_PATTERN = "[a-z][a-z0-9_-]{0,63}";

const token = z
  .string()
  .min(1)
  .regex(/^[^\0]+$/);
const flagPattern = /^--?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const flag = z.string().regex(flagPattern);
const definitionId = z
  .string()
  .regex(new RegExp(`^${ENGINE_DEFINITION_ID_PATTERN}$`));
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

export const EngineShutdownSchema = z.strictObject({
  gracePeriodSeconds: z.int().min(1).max(300),
});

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

function managedFlags(d: {
  http: { hostFlag: string; portFlag: string };
  model: { source: string } | { argument: string };
  inputs?: { argument?: string | undefined }[] | undefined;
}): string[] {
  return [
    d.http.hostFlag,
    d.http.portFlag,
    ...("argument" in d.model ? [d.model.argument] : []),
    ...(d.inputs ?? []).flatMap((input) =>
      input.argument ? [input.argument] : [],
    ),
  ];
}

function overridesFlag(token: string, reserved: ReadonlySet<string>): boolean {
  return token === "--" || reserved.has(token.split("=")[0]!);
}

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
    shutdown: EngineShutdownSchema.optional(),
    concurrencyLimit: z.int().positive().optional(),
    options: z.array(optionSchema).default([]),
  })
  .superRefine((d, ctx) => {
    const keys = [...managedFlags(d), ...d.options.map((o) => o.key)];
    if (
      d.inputs &&
      new Set(d.inputs.map((i) => i.role)).size !== d.inputs.length
    )
      ctx.addIssue({ code: "custom", message: "Input roles must be distinct" });
    if (
      new Set(keys).size !== keys.length ||
      (d.http.hostFlag !== "--host" && keys.includes("--host")) ||
      (d.http.portFlag !== "--port" && keys.includes("--port"))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Network, model and option flags must be distinct",
      });
    }
    const reserved = new Set(["--host", "--port", ...keys]);
    if (d.launch.prefix.some((t) => overridesFlag(t, reserved)))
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

export type OpenAiEngineConfig = z.infer<typeof OpenAiEngineConfigSchema>;

export function engineConfigProblem(
  definition: EngineDefinition,
  input: {
    engineConfig: OpenAiEngineConfig;
    args?: InstanceArgs | undefined;
    positionalArgs?: string[] | undefined;
  },
): string | null {
  const { model, assets = {} } = input.engineConfig;
  const inputs = definition.inputs ?? [];
  const { "--host": host, "--port": port, ...args } = input.args ?? {};
  if ((host ?? "127.0.0.1") !== "127.0.0.1")
    return "Managed OpenAI servers must listen on 127.0.0.1";
  if (
    port !== undefined &&
    ((typeof port !== "string" && typeof port !== "number") ||
      !Number.isInteger(Number(port)) ||
      Number(port) < 1 ||
      Number(port) > 65535)
  )
    return "Invalid server port";
  if (definition.model.source !== "none" && !model?.trim())
    return "A model or configuration file is required";
  if (definition.model.source === "none" && model !== undefined)
    return "This definition has no model input";
  for (const role of Object.keys(assets)) {
    if (!inputs.some((item) => item.role === role))
      return "Unknown input role: " + role;
  }
  for (const item of inputs) {
    if (item.required && !assets[item.role]?.length)
      return "Missing engine input: " + item.label;
  }
  const reserved = new Set(["--host", "--port", ...managedFlags(definition)]);
  for (const [key, value] of Object.entries(args)) {
    if (!flagPattern.test(key) || reserved.has(key))
      return "Invalid or managed argument: " + key;
    if ([value].flat().some((t) => typeof t === "string" && t.includes("\0")))
      return "Invalid argument value: " + key;
  }
  for (const option of definition.options) {
    const problem = engineOptionProblem(option, args[option.key]);
    if (problem) return option.key + ": " + problem;
    reserved.add(option.key);
  }
  if (
    input.positionalArgs?.some(
      (t) => t.includes("\0") || overridesFlag(t, reserved),
    )
  )
    return "Positional arguments cannot override managed options";
  return null;
}
