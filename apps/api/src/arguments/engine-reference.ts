import {
  type ArgumentOption,
  type ArgumentValueType,
  type EngineArgumentDeclaration,
  type EngineArgumentValueType,
} from "@arriero/core";

import { argumentDocFiles } from "./docs.js";
import {
  engineArgumentContentPaths,
  readEngineExtractMetadata,
  readStoredEngineExtract,
} from "./engine-content.js";
import { listEngineHelpSourceAdapters } from "./help-source-adapters.js";
import { defaultArgumentControl } from "./registry.js";
import { valueTypeFromChoices } from "./value-type.js";

export function listEngineArgumentReferences() {
  return listEngineHelpSourceAdapters()
    .filter((adapter) => adapter.kind === "declaration-extract")
    .map((adapter) => ({
      engineId: adapter.id,
      displayName: adapter.displayName,
    }));
}

function allowedValuesOf(option: EngineArgumentDeclaration) {
  return (option.choices ?? []).map((value) => String(value));
}

function argparseActionName(action: string | null) {
  if (!action) {
    return null;
  }
  const unquoted = action.replace(/^['"]|['"]$/g, "");
  return unquoted.slice(unquoted.lastIndexOf(".") + 1);
}

const bareFlagAction = /store_?(true|false|const)/i;

function declaredValueType(
  declared: EngineArgumentValueType | null,
): ArgumentValueType | null {
  switch (declared) {
    case "int":
    case "float":
      return "number";
    case "bool":
      return "boolean";
    case "path":
      return "path";
    case "dict":
    case "json":
      return "json";
    case "list":
      return "list";
    default:
      return null;
  }
}

export function engineArgumentValueType(
  option: EngineArgumentDeclaration,
): ArgumentValueType {
  const allowedValues = allowedValuesOf(option);
  const action = argparseActionName(option.action);
  if (action && bareFlagAction.test(action)) {
    return "flag";
  }
  if (action === "BooleanOptionalAction") {
    return "boolean";
  }
  const fromChoices = valueTypeFromChoices(allowedValues);
  if (fromChoices) {
    return fromChoices;
  }
  const declared = declaredValueType(option.type);
  if (declared) {
    return declared;
  }

  const literal =
    option.default?.kind === "literal" ? option.default.value : undefined;
  if (typeof literal === "boolean") return "boolean";
  if (typeof literal === "number") return "number";
  if (Array.isArray(literal)) return "list";
  if (literal !== null && typeof literal === "object") return "json";

  const name = option.flags[0] ?? "";
  if (/(^|-)(path|dir|directory|file)(-|$)/.test(name.replace(/^-+/, ""))) {
    return "path";
  }
  if (/\bjson\b/i.test(option.help)) return "json";
  if (/comma[- ]separated/i.test(option.help)) return "list";
  return "string";
}

function literalDefaultValue(option: EngineArgumentDeclaration): string | null {
  if (option.default?.kind !== "literal") {
    return null;
  }
  const value = option.default.value;
  if (value === null || value === undefined) {
    return null;
  }
  const rendered = typeof value === "string" ? value : JSON.stringify(value);
  return rendered ? rendered : null;
}

export function toArgumentOption(
  option: EngineArgumentDeclaration,
  engineName: string,
): ArgumentOption {
  const allowedValues = allowedValuesOf(option);
  const valueType = engineArgumentValueType(option);
  const primaryName = option.flags[0]!;
  return {
    primaryName,
    names: option.flags,
    category: option.group ?? "Other",
    valueHint: null,
    valueType,
    env: [],
    allowedValues,
    defaultValue: literalDefaultValue(option),
    help: option.help,
    helpRu: `Оригинальная справка ${engineName}: ${option.help || primaryName}`,
    helpRuSource: "fallback",
    doc: { exists: false, path: null, summary: null, updatedAt: null },
    control: defaultArgumentControl({ primaryName, valueType, allowedValues }),
    compatibility: {
      metadataSource: "registry",
      presentInBinary: false,
      binaryPrimaryName: null,
      binaryNames: [],
    },
    deprecated: /\bdeprecated\b/i.test(option.help),
  };
}

export function engineArgumentReferenceSummaries(
  enabled: (id: string) => boolean,
) {
  return listEngineArgumentReferences().map((engine) => {
    if (!enabled(engine.engineId))
      return {
        ...engine,
        entrypoint: null,
        commit: null,
        updatedAt: null,
        total: null,
        documented: 0,
      };
    const metadata = readEngineExtractMetadata(engine.engineId);
    const stored = readStoredEngineExtract(engine.engineId);
    return {
      ...engine,
      entrypoint:
        typeof metadata?.entrypoint === "string" ? metadata.entrypoint : null,
      commit: typeof metadata?.commit === "string" ? metadata.commit : null,
      updatedAt:
        typeof metadata?.updatedAt === "string" ? metadata.updatedAt : null,
      total: stored.extract?.options.length ?? null,
      documented: argumentDocFiles(
        engineArgumentContentPaths(engine.engineId).docsDirectory,
      ).length,
    };
  });
}
