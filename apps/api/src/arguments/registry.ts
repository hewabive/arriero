import type {
  ArgumentCliEncoding,
  ArgumentControl,
  ArgumentControlKind,
  ArgumentOption,
  ArgumentValueType,
} from "@arriero/core";
import {
  ArgumentCliEncodingSchema,
  ArgumentControlKindSchema,
  LlamaArgumentPresetSupportSchema,
  ArgumentValueTypeSchema,
} from "@arriero/core";
import { z } from "zod";
import definitions from "./llama-registry.json" with { type: "json" };
import {
  LlamaArgumentEstimationSchema,
  type LlamaArgumentEstimation,
} from "./estimation.js";

type ArgumentRegistryEntry = {
  option: ArgumentOption;
  estimation: LlamaArgumentEstimation;
};

const emptyDoc = {
  exists: false,
  path: null,
  summary: null,
  updatedAt: null,
};

function controlKindForValueType(
  valueType: ArgumentValueType,
  allowedValues: string[],
  primaryName: string,
): ArgumentControlKind {
  if (primaryName.includes("api-key")) return "secret";
  if (valueType === "flag") return "flag";
  if (valueType === "boolean") {
    return allowedValues.length > 0 ? "select" : "toggle";
  }
  if (valueType === "enum") return "select";
  if (valueType === "number") return "number";
  if (valueType === "path") return "path";
  if (valueType === "json") return "json";
  if (valueType === "list") return "csv-list";
  return "text";
}

function cliEncodingForValueType(
  valueType: ArgumentValueType,
): ArgumentCliEncoding {
  if (valueType === "flag") return "flag";
  if (valueType === "list") return "csv";
  return "value";
}

export function defaultArgumentControl(input: {
  primaryName: string;
  valueType: ArgumentValueType;
  allowedValues: string[];
}): ArgumentControl {
  return {
    kind: controlKindForValueType(
      input.valueType,
      input.allowedValues,
      input.primaryName,
    ),
    cliEncoding: cliEncodingForValueType(input.valueType),
    presetSupport: "supported",
  };
}

const name = z.string().trim().min(1);
const definitionSchema = z.strictObject({
  primaryName: name,
  aliases: z.array(name).default([]),
  category: name,
  valueHint: name.nullish(),
  valueType: ArgumentValueTypeSchema,
  env: z.array(name).default([]),
  allowedValues: z.array(name).default([]),
  controlKind: ArgumentControlKindSchema.optional(),
  cliEncoding: ArgumentCliEncodingSchema.optional(),
  presetSupport: LlamaArgumentPresetSupportSchema.default("supported"),
  estimation: LlamaArgumentEstimationSchema,
});

function toEntry(
  definition: z.infer<typeof definitionSchema>,
): ArgumentRegistryEntry {
  const {
    primaryName,
    aliases,
    valueHint,
    valueType,
    category,
    env,
    allowedValues,
    presetSupport,
    estimation,
  } = definition;
  const defaults = defaultArgumentControl(definition);
  return {
    estimation,
    option: {
      primaryName,
      names: [primaryName, ...aliases],
      category,
      valueHint: valueHint ?? null,
      valueType,
      env,
      allowedValues,
      defaultValue: null,
      help: "",
      helpRu: "",
      helpRuSource: "fallback",
      doc: emptyDoc,
      control: {
        kind: definition.controlKind ?? defaults.kind,
        cliEncoding: definition.cliEncoding ?? defaults.cliEncoding,
        presetSupport,
      },
      compatibility: {
        metadataSource: "registry",
        presentInBinary:
          !primaryName.startsWith("-") &&
          (presetSupport === "preset-only" ||
            presetSupport === "model-managed"),
        binaryPrimaryName: null,
        binaryNames: [],
      },
      deprecated: false,
    },
  };
}

const entries = z
  .array(definitionSchema)
  .nonempty()
  .parse(definitions)
  .map(toEntry)
  .sort((left, right) =>
    left.option.primaryName.localeCompare(right.option.primaryName),
  );

const byName = new Map<string, ArgumentRegistryEntry>();
for (const entry of entries) {
  for (const spelling of entry.option.names) {
    if (byName.has(spelling))
      throw new Error(`Duplicate llama argument: ${spelling}`);
    byName.set(spelling, entry);
  }
}

export function loadArgumentRegistry() {
  return entries;
}

export function registryEntryForName(name: string) {
  return byName.get(name);
}
