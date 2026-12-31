import {
  EngineDefinitionSchema,
  genericOpenAiEngine,
  engineOptionProblem,
  type EngineDefinition,
  type InstanceEngineConfig,
  type InstanceArgs,
} from "@arriero/core";
import { config } from "../config.js";
import { createJsonDirectoryStore } from "../config-store/directory-store.js";

export const StoredEngineDefinitionSchema = EngineDefinitionSchema.refine(
  (d) => d.id !== genericOpenAiEngine.id,
  "The generic definition is built in",
);

const definitions = createJsonDirectoryStore<EngineDefinition>({
  id: "engines",
  dir: config.enginesDir,
  schema: StoredEngineDefinitionSchema,
  key: (d) => d.id,
  requireMatchingFilename: true,
  portablePaths: true,
});

export function listEngineDefinitions() {
  return [
    genericOpenAiEngine,
    ...definitions.list().sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

export function definitionFor(engine: InstanceEngineConfig | undefined) {
  if (engine?.type !== "openai-server") return null;
  return engine.definitionId === genericOpenAiEngine.id
    ? genericOpenAiEngine
    : definitions.get(engine.definitionId);
}

export function withEnginePort<
  T extends {
    engineConfig?: InstanceEngineConfig | undefined;
    args: InstanceArgs;
  },
>(record: T): T {
  if (record.args["--port"] !== undefined) return record;
  const d = definitionFor(record.engineConfig);
  return d
    ? { ...record, args: { ...record.args, "--port": d.http.defaultPort } }
    : record;
}

export function definitionProblem(
  input: {
    engineConfig?: InstanceEngineConfig | undefined;
    args?: InstanceArgs | undefined;
    positionalArgs?: string[] | undefined;
  },
  resolveDefinition: (
    engine: InstanceEngineConfig,
  ) => EngineDefinition | null = definitionFor,
): string | null {
  const engine = input.engineConfig;
  if (engine?.type !== "openai-server") return null;
  const d = resolveDefinition(engine);
  if (!d) return "Unknown or invalid engine definition: " + engine.definitionId;
  const args = input.args ?? {};
  const host = args["--host"] ?? "127.0.0.1";
  if (host !== "127.0.0.1")
    return "Managed OpenAI servers must listen on 127.0.0.1";
  const port = args["--port"];
  if (
    port !== undefined &&
    ((typeof port !== "string" && typeof port !== "number") ||
      !Number.isInteger(Number(port)) ||
      Number(port) < 1 ||
      Number(port) > 65535)
  )
    return "Invalid server port";
  if (d.model.source !== "none" && !engine.model?.trim())
    return "A model or configuration file is required";
  if (d.model.source === "none" && engine.model !== undefined)
    return "This definition has no model input";
  for (const role of Object.keys(engine.assets ?? {})) {
    if (!d.inputs?.some((input) => input.role === role))
      return "Unknown input role: " + role;
  }
  for (const input of d.inputs ?? []) {
    if (input.required && !engine.assets?.[input.role]?.length)
      return "Missing engine input: " + input.label;
  }
  const reserved = new Set([
    ...(d.inputs ?? []).flatMap((input) =>
      input.argument ? [input.argument] : [],
    ),
    "--host",
    "--port",
    d.http.hostFlag,
    d.http.portFlag,
    ...("argument" in d.model ? [d.model.argument] : []),
  ]);
  for (const [key, value] of Object.entries(args)) {
    if (key === "--host" || key === "--port") continue;
    if (!/^--?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(key) || reserved.has(key))
      return "Invalid or managed argument: " + key;
    if ([value].flat().some((t) => typeof t === "string" && t.includes("\0")))
      return "Invalid argument value: " + key;
  }
  for (const opt of d.options) {
    const problem = engineOptionProblem(opt, args[opt.key]);
    if (problem) return opt.key + ": " + problem;
    reserved.add(opt.key);
  }
  if (
    input.positionalArgs?.some(
      (t) => t === "--" || t.includes("\0") || reserved.has(t.split("=")[0]!),
    )
  )
    return "Positional arguments cannot override managed options";
  return null;
}
