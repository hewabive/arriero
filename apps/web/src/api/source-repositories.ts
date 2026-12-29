import type {
  SourcePublisherStatus,
  PublisherProbe,
  PublisherProbeRequest,
  SourceBatchRequest,
  SourceBatch,
  SourceReleaseCheck,
  SourceRepositoryClone,
  SourceRepositoryOperationJob,
  SourceRepositoryOperationResult,
  SourceRepositorySettingsUpdate,
  SourceRepositoryStatus,
  SourceSyncReport,
} from "@arriero/core";

import { request } from "./http.js";

function sourcePath(id: string, suffix = "") {
  return `/api/source-repositories/${encodeURIComponent(id)}${suffix}`;
}

export function listSourceRepositories() {
  return request<{ data: SourceRepositoryStatus[] }>(
    "/api/source-repositories",
  );
}

export function getSourceRepositoryStatus(id: string) {
  return request<{ data: SourceRepositoryStatus }>(sourcePath(id, "/status"));
}

export function checkSourceRelease(id: string) {
  return request<{ data: SourceReleaseCheck }>(
    sourcePath(id, "/check-release"),
    {
      method: "POST",
    },
  );
}

export function getSourceRepositoryOperation(id: string) {
  return request<{ data: SourceRepositoryOperationJob | null }>(
    sourcePath(id, "/operation"),
  );
}

export function getSourceRepositoryDrift(id: string) {
  return request<{ data: SourceSyncReport }>(sourcePath(id, "/drift"));
}

export function cloneSourceRepository(
  id: string,
  input: SourceRepositoryClone,
) {
  return request<{ data: SourceRepositoryOperationJob }>(
    sourcePath(id, "/clone"),
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function updateSourceRepositorySettings(
  id: string,
  input: SourceRepositorySettingsUpdate,
) {
  return request<{ data: SourceRepositoryOperationResult }>(
    sourcePath(id, "/settings"),
    {
      method: "PUT",
      body: JSON.stringify(input),
    },
  );
}

export function pullSourceRepository(id: string) {
  return request<{ data: SourceRepositoryOperationJob }>(
    sourcePath(id, "/pull"),
    { method: "POST" },
  );
}

export function cancelSourceRepositoryOperation(id: string) {
  return request<{ data: SourceRepositoryOperationJob }>(
    sourcePath(id, "/operation/cancel"),
    { method: "POST" },
  );
}

export function listSourcePublishers() {
  return request<{ data: SourcePublisherStatus[] }>("/api/source-publishers");
}
export function comparePublisher(input: PublisherProbeRequest) {
  return request<{ data: PublisherProbe }>("/api/source-publishers/compare", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
export function startSourceBatch(input: SourceBatchRequest) {
  return request<{ data: SourceBatch }>("/api/source-batches", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
export function latestSourceBatch() {
  return request<{ data: SourceBatch | null }>("/api/source-batches/latest");
}
export function cancelSourceBatch(id: string) {
  return request<{ data: SourceBatch }>(
    "/api/source-batches/" + encodeURIComponent(id) + "/cancel",
    { method: "POST", body: "{}" },
  );
}
