import type { HelpComponent, HelpContext, HelpManifest } from "@arriero/core";
export const helpNames: Record<HelpComponent, string> = {
  "llama.cpp": "llama.cpp",
  vllm: "vLLM",
  sglang: "SGLang",
};
export const helpReasons: Record<HelpContext["reason"], string> = {
  exact: "Exact match",
  compatible: "Compatible",
  unknown: "Unknown version",
  dirty: "Modified build",
  disabled: "Disabled",
  missing: "No edition",
  incompatible: "No compatible edition",
  conflict: "Conflicting releases",
  "unavailable-pin": "Pinned edition unavailable",
  manual: "Reference only",
  invalid: "Invalid edition",
};
export function editionLabel(manifest: HelpManifest) {
  const { target } = manifest;
  const version = target.version ?? target.commit?.slice(0, 10);
  return [
    manifest.distribution === "sglang-kt" ? "SGLang KT" : null,
    version,
    target.kernelVersion ? `kernel ${target.kernelVersion}` : null,
    `r${manifest.revision}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
