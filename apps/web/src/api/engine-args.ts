import type {
  ArgumentCatalog,
  HelpContext,
  EngineHelpSourceSync,
  LlamaArgumentEngineeringDoc,
} from "@arriero/core";

import { buildQuery, request } from "./http.js";

export type EngineArgumentReferenceSummary = {
  engineId: string;
  displayName: string;
  entrypoint: string | null;
  commit: string | null;
  updatedAt: string | null;
  total: number | null;
  documented: number;
};

export async function listEngineArgumentReferences() {
  return request<{ data: EngineArgumentReferenceSummary[] }>(
    "/api/engine-args/references",
  );
}

type HelpRead = Pick<HelpContext, "edition" | "target">;

function helpPath(engineId: string | undefined, part: string, help: HelpRead) {
  const prefix = engineId
    ? `/api/engine-args/${encodeURIComponent(engineId)}`
    : "/api/llama-args";
  return `${prefix}/${part}${buildQuery({ edition: help.edition ?? undefined, ...help.target })}`;
}

export async function getEngineArgumentReference(
  engineId: string | undefined,
  help: HelpRead,
) {
  return request<{ data: ArgumentCatalog }>(
    helpPath(engineId, "reference", help),
  );
}

export async function getEngineArgumentDoc(
  engineId: string | undefined,
  primaryName: string,
  help: HelpRead,
) {
  return request<{ data: LlamaArgumentEngineeringDoc }>(
    helpPath(engineId, `docs/${encodeURIComponent(primaryName)}`, help),
  );
}

export async function listEngineHelpSources() {
  return request<{ data: EngineHelpSourceSync[] }>(
    "/api/engine-args/help-sources",
  );
}

export async function getEngineHelpSourceDiff(engineId: string) {
  return request<{ data: { diff: string } }>(
    `/api/engine-args/help-sources/${encodeURIComponent(engineId)}/diff`,
  );
}
