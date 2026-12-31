import {
  EngineDefinitionSchema,
  engineConfigProblem,
  genericOpenAiEngine,
  type EngineDefinition,
  type InstanceEngineConfig,
  type InstanceArgs,
} from "@arriero/core";
import { resolve } from "node:path";

import { config } from "../config.js";
import { createJsonDirectoryStore } from "../config-store/directory-store.js";
import { instanceWorkingDirectory } from "./working-directory.js";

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

function definitionById(id: string): EngineDefinition | null {
  return id === genericOpenAiEngine.id
    ? genericOpenAiEngine
    : definitions.get(id);
}

export function definitionFor(engine: InstanceEngineConfig | undefined) {
  return engine?.type === "openai-server"
    ? definitionById(engine.definitionId)
    : null;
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
  findDefinition: (
    id: string,
  ) => EngineDefinition | null | undefined = definitionById,
): string | null {
  const { engineConfig, args, positionalArgs } = input;
  if (engineConfig?.type !== "openai-server") return null;
  const definition = findDefinition(engineConfig.definitionId);
  return definition
    ? engineConfigProblem(definition, { engineConfig, args, positionalArgs })
    : "Unknown or invalid engine definition: " + engineConfig.definitionId;
}

export function configuredPaths(source: {
  engineConfig?: InstanceEngineConfig | undefined;
  cwd?: string | undefined;
  binaryPath: string;
}): { assets: { role: string; path: string }[]; model: string | null } {
  const engine = source.engineConfig;
  if (engine?.type !== "openai-server") return { assets: [], model: null };
  const cwd = instanceWorkingDirectory(source);
  return {
    assets: Object.entries(engine.assets ?? {}).flatMap(([role, paths]) =>
      paths.map((path) => ({ role, path: resolve(cwd, path) })),
    ),
    model: engine.model ? resolve(cwd, engine.model) : null,
  };
}
