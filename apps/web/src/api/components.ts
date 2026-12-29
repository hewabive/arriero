import type {
  HelpComponent,
  HelpComparison,
  HelpComparisonRequest,
  HelpRepositorySpec,
  HelpCopy,
  HelpInstallation,
  HelpJob,
  HelpOperation,
  HelpSettings,
  HelpSource,
  HelpSelectionChange,
  HelpContext,
  HelpTransition,
  HelpTransitionCheck,
} from "@arriero/core";

import { request } from "./http.js";

const base = "/api/components/help";

export function previewHelpTransition(
  component: HelpComponent,
  check?: HelpTransitionCheck,
) {
  return request<{ data: HelpTransition }>(
    `${base}/${component}/transition`,
    check ? { method: "POST", body: JSON.stringify(check) } : {},
  );
}

export function compareHelp(input: HelpComparisonRequest) {
  return request<{ data: HelpComparison }>(base + "/compare", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function inspectHelpRepository(
  component: HelpComponent,
  origin: string,
) {
  return request<{ data: HelpRepositorySpec }>(
    base + "/" + component + "/inspect",
    { method: "POST", body: JSON.stringify({ origin }) },
  );
}

export function listHelpSources() {
  return request<{ data: HelpSource[] }>(base);
}

export function saveHelpSource(source: HelpSource, settings: HelpSettings) {
  return request<{ data: HelpSettings }>(`${base}/${source.component}`, {
    method: "PUT",
    headers: { "If-Match": JSON.stringify(source.revision) },
    body: JSON.stringify(settings),
  });
}

export function listHelpInstallations(component: HelpComponent) {
  return request<{ data: HelpInstallation[] }>(
    `${base}/${component}/installations`,
  );
}

export function listHelpCopies(component: HelpComponent) {
  return request<{ data: HelpCopy[] }>(`${base}/${component}/editions`);
}

export function removeHelpCopy(component: HelpComponent, id: string) {
  return request<{ data: string }>(
    `${base}/${component}/editions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function changeHelpSelection(change: HelpSelectionChange) {
  return request<{ data: HelpContext }>("/api/engine-args/selection", {
    method: "PUT",
    body: JSON.stringify(change),
  });
}

export function latestHelpJob(component: HelpComponent) {
  return request<{ data: HelpJob | null }>(`${base}/${component}/latest`);
}

export function startHelpJob(operation: HelpOperation) {
  return request<{ data: HelpJob }>(base + "/jobs", {
    method: "POST",
    body: JSON.stringify(operation),
  });
}

export function cancelHelpJob(id: string) {
  return request<{ data: HelpJob }>(
    `${base}/jobs/${encodeURIComponent(id)}/cancel`,
    { method: "POST", body: "{}" },
  );
}
