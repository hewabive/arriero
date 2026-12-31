import {
  engineOptionProblem,
  genericOpenAiEngine,
  InstanceArgsSchema,
  type EngineDefinition,
  type Instance,
  type InstanceArgs,
} from "@arriero/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { listEngineDefinitions } from "../../api/client";

function initialDraft(instance?: Instance) {
  const engine =
    instance?.engineConfig?.type === "openai-server"
      ? instance.engineConfig
      : null;
  const args: InstanceArgs = { ...instance?.args };
  delete args["--port"];
  delete args["--host"];
  return {
    id: engine?.definitionId ?? genericOpenAiEngine.id,
    model: engine?.model ?? "",
    assets: Object.fromEntries(
      Object.entries(engine?.assets ?? {}).map(([role, paths]) => [
        role,
        paths.join("\n"),
      ]),
    ),
    servedModelName: engine?.servedModelName ?? "",
    tokens: JSON.stringify(instance?.positionalArgs ?? []),
    args,
  };
}

export function useEngineDefinitionForm(
  enabled: boolean,
  nodeId: string | null,
) {
  const query = useQuery({
    queryKey: ["engine-definitions", nodeId],
    queryFn: listEngineDefinitions,
    enabled,
    staleTime: 0,
  });
  const [draft, setDraft] = useState(initialDraft);
  const definitions = query.data?.data ?? [genericOpenAiEngine];
  const definition = definitions.find((d) => d.id === draft.id);
  function update(patch: Partial<typeof draft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }
  function select(next: EngineDefinition) {
    setDraft({ ...initialDraft(), id: next.id });
  }
  function option(key: string, value: InstanceArgs[string] | undefined) {
    const args = { ...draft.args };
    if (value === undefined) delete args[key];
    else args[key] = value;
    update({ args });
  }
  function inputAssets() {
    const assets: Record<string, string[]> = {};
    for (const input of definition?.inputs ?? []) {
      const paths = (draft.assets[input.role] ?? "")
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean);
      if (input.required && !paths.length)
        throw new Error("Enter " + input.label);
      if (paths.length) assets[input.role] = paths;
    }
    return assets;
  }
  function serialize(network: InstanceArgs) {
    if (!definition) throw new Error("Missing engine definition " + draft.id);
    const model = draft.model.trim();
    if (definition.model.source !== "none" && !model)
      throw new Error("Enter a model or configuration file");
    const assets = inputAssets();
    const servedModelName = draft.servedModelName.trim();
    const positionalArgs: unknown = JSON.parse(draft.tokens.trim() || "[]");
    if (
      !Array.isArray(positionalArgs) ||
      !positionalArgs.every((item): item is string => typeof item === "string")
    )
      throw new Error("Extra arguments must be a JSON array of strings");
    for (const opt of definition.options) {
      const problem = engineOptionProblem(opt, draft.args[opt.key]);
      if (problem) throw new Error(opt.label + " — " + problem);
    }
    return {
      args: InstanceArgsSchema.parse({ ...draft.args, ...network }),
      positionalArgs,
      engineConfig: {
        type: "openai-server" as const,
        definitionId: definition.id,
        ...(Object.keys(assets).length ? { assets } : {}),
        ...(model ? { model } : {}),
        ...(servedModelName ? { servedModelName } : {}),
      },
    };
  }
  return {
    draft,
    definition,
    definitions,
    error: query.error,
    loading: query.isFetching,
    reset: (instance?: Instance) => setDraft(initialDraft(instance)),
    update,
    option,
    select,
    serialize,
  };
}
