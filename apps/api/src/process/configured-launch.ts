import {
  EngineHealthSchema,
  EngineShutdownSchema,
  InstanceMemoryDrawSchema,
  type Instance,
  type InstanceArgs,
} from "@arriero/core";
import { existsSync } from "node:fs";
import { z } from "zod";

import {
  configuredPaths,
  definitionFor,
  definitionProblem,
} from "../instances/engine-definitions.js";
import { instanceWorkingDirectory } from "../instances/working-directory.js";
import {
  fileIdentity,
  normalizedPath,
} from "../memory-assessment/fingerprint.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { sortedByKey } from "../utils/sort.js";
import { engineArgvBuilder } from "./argv.js";

export const ConfiguredRunSchema = z.object({
  definitionId: z.string(),
  memory: InstanceMemoryDrawSchema.array().optional(),
  inputs: z
    .array(
      z.object({ role: z.string(), path: z.string(), resolved: z.string() }),
    )
    .optional(),
  fingerprint: z.string(),
  host: z.literal("127.0.0.1"),
  port: z.int().positive().max(65535),
  model: z.string().nullable(),
  health: EngineHealthSchema,
  shutdown: EngineShutdownSchema.optional(),
  concurrencyLimit: z.int().positive().optional(),
});

export type ConfiguredRun = z.infer<typeof ConfiguredRunSchema>;

export function configuredLaunch(instance: Instance) {
  const engine = instance.engineConfig;
  const definition = definitionFor(engine);
  if (
    engine?.type !== "openai-server" ||
    !definition ||
    definitionProblem(instance)
  )
    return null;
  const cwd = instanceWorkingDirectory(instance);
  const paths = configuredPaths(instance);
  const { http, launch, model } = definition;
  const host = "127.0.0.1" as const;
  const port = Number(instance.args["--port"] ?? http.defaultPort);
  const args: InstanceArgs = {};
  for (const opt of definition.options)
    if (opt.default !== undefined) args[opt.key] = opt.default;
  Object.assign(args, instance.args);
  delete args["--host"];
  delete args["--port"];
  const tokens = [...launch.prefix, ...(instance.positionalArgs ?? [])];
  if (engine.model) {
    if (model.source === "positional") tokens.push(engine.model);
    if ("argument" in model) args[model.argument] = engine.model;
  }
  const inputs = sortedByKey(paths.assets, (asset) => asset.role);
  for (const { role, argument } of definition.inputs ?? []) {
    if (argument)
      for (const item of inputs)
        if (item.role === role) tokens.push(argument, item.path);
  }
  if (paths.model && existsSync(paths.model))
    inputs.push({ role: "model", path: paths.model });
  const resolvedInputs = inputs.map((input) => ({
    ...input,
    resolved: normalizedPath(input.path),
  }));
  return {
    binaryPath: instance.binaryPath,
    cwd,
    cliArgs: [
      ...engineArgvBuilder(launch.arguments)(args, tokens),
      http.hostFlag,
      host,
      http.portFlag,
      String(port),
    ],
    configured: {
      definitionId: definition.id,
      memory: structuredClone(instance.memory),
      fingerprint: canonicalJsonDigest({
        definition,
        memory: instance.memory,
        inputs: resolvedInputs.map((i) => ({
          ...i,
          identity: fileIdentity(i.resolved),
        })),
      }),
      ...(resolvedInputs.length ? { inputs: resolvedInputs } : {}),
      host,
      port,
      model: engine.servedModelName ?? null,
      health: definition.health,
      ...(definition.shutdown ? { shutdown: definition.shutdown } : {}),
      ...(definition.concurrencyLimit
        ? { concurrencyLimit: definition.concurrencyLimit }
        : {}),
    },
  };
}
