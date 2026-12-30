import {
  EngineHealthSchema,
  type Instance,
  type InstanceArgs,
} from "@arriero/core";
import { dirname, resolve } from "node:path";
import { z } from "zod";

import {
  definitionFor,
  definitionProblem,
} from "../instances/engine-definitions.js";
import { fileIdentity } from "../memory-assessment/fingerprint.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { engineArgvBuilder } from "./argv.js";

export const ConfiguredRunSchema = z.object({
  definitionId: z.string(),
  fingerprint: z.string(),
  host: z.literal("127.0.0.1"),
  port: z.int().positive().max(65535),
  model: z.string().nullable(),
  health: EngineHealthSchema,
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
  const cwd = instance.cwd ?? dirname(instance.binaryPath);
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
  const input =
    model.source === "config-file" && engine.model
      ? fileIdentity(resolve(cwd, engine.model))
      : null;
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
      fingerprint: canonicalJsonDigest({ definition, input }),
      host,
      port,
      model: engine.servedModelName ?? null,
      health: definition.health,
      ...(definition.concurrencyLimit
        ? { concurrencyLimit: definition.concurrencyLimit }
        : {}),
    },
  };
}
