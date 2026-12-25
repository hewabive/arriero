import type {
  ArgumentCatalog,
  ArgumentDefaults,
  InstanceKind,
  LlamaArgumentDocsSyncReport,
  LlamaArgumentHelpDiff,
} from "@arriero/core";

import { buildQuery, request } from "./http.js";

export async function getLlamaArguments(
  binaryPath?: string,
  options?: { kind?: InstanceKind; refresh?: boolean; refId?: string | null },
) {
  const query = buildQuery({
    binaryPath,
    kind: options?.kind,
    refId: options?.refId ?? undefined,
    refresh: options?.refresh ? "true" : undefined,
  });
  return request<{ data: ArgumentCatalog }>(`/api/llama-args${query}`);
}

export async function getLlamaArgumentDocsSyncReport() {
  return request<{ data: LlamaArgumentDocsSyncReport }>(
    "/api/llama-args/docs-sync",
  );
}

export async function getLlamaArgumentHelpDiff() {
  return request<{ data: LlamaArgumentHelpDiff }>(
    "/api/llama-args/docs-sync/diff",
  );
}

export async function getLlamaArgumentDefaults() {
  return request<{ data: ArgumentDefaults }>("/api/llama-args/defaults");
}

export async function updateLlamaArgumentDefaults(input: ArgumentDefaults) {
  return request<{ data: ArgumentDefaults }>("/api/llama-args/defaults", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}
