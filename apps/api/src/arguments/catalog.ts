import type {
  EngineArgumentCatalogParserId,
  ArgumentCatalog,
  ArgumentOption,
} from "@arriero/core";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  getCachedArgumentCatalog,
  saveArgumentCatalog,
  type CachedArgumentCatalog,
} from "./repository.js";
import { withArgumentDocIndex } from "./docs.js";
import {
  defaultArgumentControl,
  loadArgumentRegistry,
  registryEntryForName,
} from "./registry.js";
import {
  binaryStat,
  defaultBinaryPath,
  runHelpAsync,
} from "./binary-discovery.js";
import {
  readArgumentCatalogSidecar,
  writeArgumentCatalogSidecar,
} from "./sidecar.js";
import {
  parseLlamaArgumentOptions,
  parseLlamaHelpTable,
} from "./help-parser.js";
import { parseVllmArgumentOptions } from "./vllm-help-parser.js";
import { parseSglangArgumentOptions } from "./sglang-help-parser.js";
import {
  vllmFallbackArgumentOptions,
  vllmFallbackHelpHash,
} from "./vllm-fallback.js";
import {
  sglangFallbackArgumentOptions,
  sglangFallbackHelpHash,
} from "./sglang-fallback.js";
import {
  categoryNameRu,
  helpRuOverlay,
  optionFallbackHelpRu,
} from "./help-text-ru.js";

export { defaultBinaryPath } from "./binary-discovery.js";
export { parseLlamaArgumentOptions } from "./help-parser.js";

export type ArgumentCatalogHelpParserId = Exclude<
  EngineArgumentCatalogParserId,
  "none"
>;

const HELP_PARSERS: Record<
  ArgumentCatalogHelpParserId,
  (helpOutput: string) => ArgumentOption[]
> = {
  "llama-help": parseLlamaArgumentOptions,
  "vllm-help": parseVllmArgumentOptions,
  "sglang-help": parseSglangArgumentOptions,
};

const HELP_INVOCATIONS: Record<
  ArgumentCatalogHelpParserId,
  { args: string[]; timeoutMs: number }
> = {
  "llama-help": { args: ["--help"], timeoutMs: 10_000 },
  "vllm-help": { args: ["serve", "--help=all"], timeoutMs: 60_000 },
  "sglang-help": { args: ["serve", "--help"], timeoutMs: 60_000 },
};

function helpCommand(
  binaryPath: string,
  parserId: ArgumentCatalogHelpParserId,
) {
  const invocation = helpInvocation(binaryPath, parserId);
  return [invocation.binaryPath, ...invocation.args];
}

function sglangLanguageServerHelpInvocation(
  binaryPath: string,
  timeoutMs: number,
) {
  const venvPython = resolve(
    dirname(binaryPath),
    process.platform === "win32" ? "python.exe" : "python",
  );
  return existsSync(venvPython)
    ? {
        binaryPath: venvPython,
        args: ["-m", "sglang.launch_server", "--help"],
        timeoutMs,
      }
    : null;
}

function helpInvocation(
  binaryPath: string,
  parserId: ArgumentCatalogHelpParserId,
) {
  const configured = HELP_INVOCATIONS[parserId];
  const umbrellaCliInvocation = { binaryPath, ...configured };
  if (parserId !== "sglang-help") {
    return umbrellaCliInvocation;
  }
  return (
    sglangLanguageServerHelpInvocation(binaryPath, configured.timeoutMs) ??
    umbrellaCliInvocation
  );
}

function nowIso() {
  return new Date().toISOString();
}

function catalogMatchesBinary(
  cached: CachedArgumentCatalog,
  stat: ReturnType<typeof binaryStat>,
) {
  const primaryNames = new Set(
    cached.options.map((option) => option.primaryName),
  );
  return (
    stat.runtimeFingerprint !== null &&
    cached.runtimeFingerprint === stat.runtimeFingerprint &&
    cached.binarySize === stat.binarySize &&
    cached.binaryMtimeMs === stat.binaryMtimeMs &&
    primaryNames.size === cached.options.length &&
    (cached.parserId === "llama-help" ||
      cached.options.every((option) =>
        option.names.every(
          (name) => name === option.primaryName || !primaryNames.has(name),
        ),
      ))
  );
}

function isCacheCurrent(
  cached: CachedArgumentCatalog,
  stat: ReturnType<typeof binaryStat>,
  parserId: ArgumentCatalogHelpParserId,
) {
  return catalogMatchesBinary(cached, stat) && cached.parserId === parserId;
}

export function getCurrentCachedCatalog(
  binaryPath: string,
): CachedArgumentCatalog | null {
  let stat: ReturnType<typeof binaryStat>;
  try {
    stat = binaryStat(binaryPath);
  } catch {
    return null;
  }
  const cached = getCachedArgumentCatalog(binaryPath);
  if (cached && catalogMatchesBinary(cached, stat)) {
    return cached;
  }
  const fromSidecar = readArgumentCatalogSidecar(binaryPath, stat);
  return fromSidecar && catalogMatchesBinary(fromSidecar, stat)
    ? fromSidecar
    : null;
}

function applyArgumentHelp(options: ArgumentOption[]) {
  return options.map((option) => {
    const category = categoryNameRu(option.category);
    const builtinHelp = helpRuOverlay[option.primaryName];
    if (builtinHelp) {
      return {
        ...option,
        category,
        helpRu: builtinHelp,
        helpRuSource: "builtin" as const,
      };
    }

    return {
      ...option,
      category,
      helpRu: optionFallbackHelpRu(option),
      helpRuSource: "fallback" as const,
    };
  });
}

function mergeWithArgumentRegistry(
  binaryOptions: ArgumentOption[],
  registry: ReturnType<typeof loadArgumentRegistry>,
): ArgumentOption[] {
  const matchedRegistryNames = new Set<string>();
  const merged: ArgumentOption[] = [];

  for (const binaryOption of binaryOptions) {
    const registryEntry = binaryOption.names
      .map(registryEntryForName)
      .find(Boolean);

    if (!registryEntry) {
      merged.push({
        ...binaryOption,
        control: defaultArgumentControl({
          primaryName: binaryOption.primaryName,
          valueType: binaryOption.valueType,
          allowedValues: binaryOption.allowedValues,
        }),
        compatibility: {
          metadataSource: "binary",
          presentInBinary: true,
          binaryPrimaryName: binaryOption.primaryName,
          binaryNames: binaryOption.names,
        },
      });
      continue;
    }

    matchedRegistryNames.add(registryEntry.option.primaryName);
    const registryOption = registryEntry.option;
    const allowedValues = binaryOption.allowedValues;
    const unknownChoices =
      !allowedValues.length &&
      (registryOption.valueType === "enum" ||
        (registryOption.valueType === "boolean" &&
          binaryOption.valueHint !== null));
    const valueType = unknownChoices ? "string" : registryOption.valueType;
    const control = unknownChoices
      ? defaultArgumentControl({
          primaryName: registryOption.primaryName,
          valueType,
          allowedValues,
        })
      : registryOption.control;
    merged.push({
      ...binaryOption,
      primaryName: registryOption.primaryName,
      category: registryOption.category,
      valueType,
      control: {
        ...control,
        presetSupport: registryOption.control.presetSupport,
      },
      compatibility: {
        metadataSource: "registry",
        presentInBinary: true,
        binaryPrimaryName: binaryOption.primaryName,
        binaryNames: binaryOption.names,
      },
      deprecated: binaryOption.deprecated || registryOption.deprecated,
    });
  }

  for (const registryEntry of registry) {
    if (matchedRegistryNames.has(registryEntry.option.primaryName)) {
      continue;
    }
    merged.push(registryEntry.option);
  }

  return merged.sort(
    (left, right) =>
      left.category.localeCompare(right.category) ||
      left.primaryName.localeCompare(right.primaryName),
  );
}

export function llamaReferenceOptions(snapshot?: string) {
  const registry = loadArgumentRegistry();
  if (snapshot === undefined)
    return applyArgumentHelp(registry.map((entry) => entry.option));
  const presetKeys = registry.filter(
    (entry) => !entry.option.primaryName.startsWith("-"),
  );
  const options = mergeWithArgumentRegistry(
    parseLlamaHelpTable(snapshot),
    presetKeys,
  );
  return applyArgumentHelp(
    options.map((option) =>
      option.primaryName.startsWith("-")
        ? {
            ...option,
            compatibility: {
              metadataSource: "registry" as const,
              presentInBinary: false,
              binaryPrimaryName: null,
              binaryNames: [],
            },
          }
        : option,
    ),
  );
}

type MemoizedMergedCatalog = {
  runtimeFingerprint: string | null;
  parserId: ArgumentCatalogHelpParserId;
  catalog: Omit<ArgumentCatalog, "cache">;
};

const mergedCatalogMemo = new Map<string, MemoizedMergedCatalog>();

function memoizedMergedCatalog(
  binaryPath: string,
  stat: ReturnType<typeof binaryStat>,
  parserId: ArgumentCatalogHelpParserId,
): ArgumentCatalog | null {
  const memo = mergedCatalogMemo.get(binaryPath);
  if (
    !memo ||
    stat.runtimeFingerprint === null ||
    memo.runtimeFingerprint !== stat.runtimeFingerprint ||
    memo.parserId !== parserId
  ) {
    return null;
  }
  return {
    ...memo.catalog,
    cache: { hit: true, refreshed: false, stale: false },
  };
}

function toCatalog(input: {
  binaryPath: string;
  cached: CachedArgumentCatalog;
  cache: ArgumentCatalog["cache"];
  parserId: ArgumentCatalogHelpParserId;
}): ArgumentCatalog {
  const registry =
    input.parserId === "llama-help" ? loadArgumentRegistry() : null;
  const options = registry
    ? applyArgumentHelp(
        mergeWithArgumentRegistry(input.cached.options, registry),
      )
    : input.cached.options;
  const catalog: Omit<ArgumentCatalog, "cache"> = {
    binaryPath: input.binaryPath,
    generatedAt: input.cached.generatedAt,
    source: {
      kind: input.cached.helpHash.startsWith("fallback:") ? "fallback" : "help",
      command: input.cached.helpHash.startsWith("fallback:")
        ? [
            "arriero",
            input.parserId === "sglang-help"
              ? "sglang-fallback-catalog"
              : "vllm-fallback-catalog",
          ]
        : helpCommand(input.binaryPath, input.parserId),
      hash: input.cached.helpHash,
      binarySize: input.cached.binarySize,
      binaryModifiedAt: input.cached.binaryModifiedAt,
    },
    options,
  };
  mergedCatalogMemo.set(input.binaryPath, {
    runtimeFingerprint: input.cached.runtimeFingerprint ?? null,
    parserId: input.parserId,
    catalog,
  });
  return { ...catalog, cache: input.cache };
}

function fallbackCatalog(parserId: ArgumentCatalogHelpParserId) {
  if (parserId === "vllm-help") {
    return {
      helpHash: vllmFallbackHelpHash,
      options: vllmFallbackArgumentOptions(),
    };
  }
  if (parserId === "sglang-help") {
    return {
      helpHash: sglangFallbackHelpHash,
      options: sglangFallbackArgumentOptions(),
    };
  }
  return null;
}

async function generateCatalogAsync(
  binaryPath: string,
  stat: ReturnType<typeof binaryStat>,
  parserId: ArgumentCatalogHelpParserId,
) {
  const invocation = helpInvocation(binaryPath, parserId);
  let helpHash: string;
  let options: ArgumentOption[];
  try {
    const helpOutput = await runHelpAsync(
      invocation.binaryPath,
      invocation.args,
      invocation.timeoutMs,
    );
    helpHash = createHash("sha256").update(helpOutput).digest("hex");
    options = HELP_PARSERS[parserId](helpOutput);
    if (options.length === 0)
      throw new Error("engine help contained no argument options");
  } catch (error) {
    const fallback = fallbackCatalog(parserId);
    if (!fallback) throw error;
    helpHash = fallback.helpHash;
    options = fallback.options;
  }
  if (
    binaryStat(binaryPath, parserId).runtimeFingerprint !==
    stat.runtimeFingerprint
  ) {
    throw new Error("engine installation changed during help inspection");
  }
  const saved = saveArgumentCatalog({
    runtimeFingerprint: stat.runtimeFingerprint,
    binaryPath,
    binarySize: stat.binarySize,
    binaryMtimeMs: stat.binaryMtimeMs,
    binaryModifiedAt: stat.binaryModifiedAt,
    helpHash,
    options,
    generatedAt: nowIso(),
    parserId,
  });
  writeArgumentCatalogSidecar(saved);
  return saved;
}

const catalogsInFlight = new Map<string, Promise<ArgumentCatalog>>();

export async function getArgumentCatalogAsync(
  binaryPathInput?: string,
  input?: {
    refresh?: boolean;
    parserId?: ArgumentCatalogHelpParserId;
    docs?: boolean | { directory: string };
  },
): Promise<ArgumentCatalog> {
  const binaryPath = resolve(binaryPathInput || defaultBinaryPath());
  const parserId = input?.parserId ?? "llama-help";
  const refresh = input?.refresh ?? false;
  const docs = input?.docs ?? false;
  if (!existsSync(binaryPath)) {
    throw new Error(`engine binary not found: ${binaryPath}`);
  }
  const stat = binaryStat(binaryPath, parserId);
  const key = `${binaryPath}|${parserId}|${stat.runtimeFingerprint}|${refresh ? "refresh" : "cached"}`;
  let loading = catalogsInFlight.get(key);
  if (!loading) {
    loading = loadArgumentCatalog(binaryPath, parserId, refresh, stat).finally(
      () => {
        catalogsInFlight.delete(key);
      },
    );
    catalogsInFlight.set(key, loading);
  }
  return docs && parserId === "llama-help"
    ? loading.then((catalog) => ({
        ...catalog,
        options: withArgumentDocIndex(
          catalog.options,
          typeof docs === "object" ? docs.directory : undefined,
        ),
      }))
    : loading;
}

async function loadArgumentCatalog(
  binaryPath: string,
  parserId: ArgumentCatalogHelpParserId,
  refresh: boolean,
  stat: ReturnType<typeof binaryStat>,
): Promise<ArgumentCatalog> {
  if (!refresh) {
    const memoized = memoizedMergedCatalog(binaryPath, stat, parserId);
    if (memoized) {
      return memoized;
    }
  }
  const cached = getCachedArgumentCatalog(binaryPath);
  const stale = cached ? !isCacheCurrent(cached, stat, parserId) : false;
  if (cached && !stale && !refresh) {
    return toCatalog({
      binaryPath,
      cached,
      cache: { hit: true, refreshed: false, stale: false },
      parserId,
    });
  }
  if (!refresh) {
    const fromSidecar = readArgumentCatalogSidecar(binaryPath, stat);
    if (fromSidecar && isCacheCurrent(fromSidecar, stat, parserId)) {
      return toCatalog({
        binaryPath,
        cached: saveArgumentCatalog(fromSidecar),
        cache: { hit: true, refreshed: false, stale: false },
        parserId,
      });
    }
  }
  return toCatalog({
    binaryPath,
    cached: await generateCatalogAsync(binaryPath, stat, parserId),
    cache: { hit: false, refreshed: true, stale },
    parserId,
  });
}
