import type {
  HelpComponent,
  HelpReview,
  HelpManifest,
  HelpRepositorySpec,
  HelpSeries,
} from "@arriero/core";
export const helpNames: Record<HelpComponent, string> = {
  "llama.cpp": "llama.cpp",
  vllm: "vLLM",
  sglang: "SGLang",
};
export const cpuBaseNotice =
  "This edition covers the base vLLM release. Available options and defaults may differ on CPU.";
export const helpReasons: Record<HelpReview["reason"], string> = {
  base: "Base release · Compatibility unverified",
  earlier: "Earlier release · Compatibility unverified",
  observed: "Locally compared",
  exact: "Exact match",
  compatible: "Compatible",
  "cpu-base": "CPU base release",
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
export function seriesLabel(series: HelpSeries) {
  return [series.locale, series.publisher, series.title].join(" · ");
}
export function repositoryLabel(repository: HelpRepositorySpec) {
  return repository.series
    ? seriesLabel(repository.series)
    : "Legacy · " + repository.origin;
}
export function editionLabel(
  manifest: HelpManifest,
  repository?: HelpRepositorySpec,
) {
  const { target } = manifest;
  const version = target.version ?? target.commit?.slice(0, 10);
  return [
    manifest.distribution === "sglang-kt" ? "SGLang KT" : null,
    version,
    target.kernelVersion ? `kernel ${target.kernelVersion}` : null,
    `r${manifest.revision}`,
    repository ? repositoryLabel(repository) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
