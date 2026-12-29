import {
  EngineArgumentExtractSchema,
  type EngineArgumentDeclaration,
  type EngineArgumentExtract,
} from "@arriero/core";

import { canonicalJsonDigest } from "../utils/canonical-json.js";

type ParsedExtract =
  | { extract: EngineArgumentExtract; error: null }
  | { extract: null; error: string };

export function parseEngineArgumentExtract(payload: string): ParsedExtract {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch (error) {
    return {
      extract: null,
      error: `extract is not valid JSON: ${(error as Error).message}`,
    };
  }
  const parsed = EngineArgumentExtractSchema.safeParse(json);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return {
      extract: null,
      error:
        `extract does not match the schema: ${issue?.path.join(".") ?? "?"} ${issue?.message ?? ""}`.trim(),
    };
  }
  return { extract: parsed.data, error: null };
}

function surfaceOf(option: EngineArgumentDeclaration) {
  return {
    flags: option.flags,
    group: option.group,
    help: option.help,
    choices: option.choices,
    type: option.type,
    optional: option.optional ?? false,
    default: option.default,
    action: option.action,
    hidden: option.hidden,
  };
}

export function engineArgumentSurfaceHash(extract: EngineArgumentExtract) {
  return canonicalJsonDigest({
    engine: extract.engine,
    entrypoint: extract.entrypoint,
    options: extract.options.map(surfaceOf),
  });
}

export function normalizeHelpPayload(payload: string) {
  return `${payload.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd()}\n`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function shorten(value: string, limit = 140) {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}
