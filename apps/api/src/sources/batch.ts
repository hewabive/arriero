import type {
  SourceBatch,
  SourceBatchItem,
  SourceBatchRequest,
  SourcePublisher,
} from "@arriero/core";
import { isDeepStrictEqual } from "node:util";
import { getActiveJob, registerActiveJob } from "../jobs/registry.js";
import { createJobStore } from "../jobs/store.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { newId } from "../utils/id.js";
import { inspectRemote, syncCheckout } from "./checkout-sync.js";
import {
  getSourceRepositoryOperationJob,
  startSourceRepositoryPull,
} from "./jobs.js";
import { assertSourceContentCanChange } from "./operations.js";
import {
  attachPublisher,
  engineSource,
  forgetPublisher,
  publisherIndex,
  publisherStatus,
  sourceError,
  sourcePublishers,
} from "./publishers.js";
import {
  getSourceRepositoryDefinition,
  listSourceRepositoryDefinitions,
} from "./registry.js";
import {
  getSourceRepositorySpec,
  getSourceRepositoryStatus,
} from "./repository.js";
import { withSourceRepositoryOperation } from "./state.js";

const domain = "source-batch";
const jobs = createJobStore<SourceBatch>({ historyLimit: 16 });

export function latestSourceBatch() {
  return jobs.list(1)[0] ?? null;
}
export function sourceBatch(id: string) {
  return jobs.get(id);
}
export function cancelSourceBatch(id: string) {
  const active = getActiveJob(domain);
  if (active?.jobId === id) active.cancel();
  return jobs.get(id);
}

function row(sourceId: string, directory: string | null): SourceBatchItem {
  return {
    sourceId,
    directory,
    status: "queued",
    message: "Waiting",
    before: null,
    after: null,
    remote: null,
  };
}
function skip(item: SourceBatchItem, message: string) {
  item.status = "skipped";
  item.message = message;
}

async function engine(
  item: SourceBatchItem,
  sync: boolean,
  signal: AbortSignal,
) {
  const { sourceId } = item;
  const repo = await getSourceRepositoryStatus(sourceId);
  if (repo.state === "missing") return skip(item, "Not cloned");
  if (!repo.valid || !repo.currentCommit)
    throw new Error(repo.error ?? "Invalid checkout");
  item.before = repo.currentCommit;
  if (repo.activeOperation) return skip(item, "Source operation in progress");
  if (repo.originMatches !== true)
    throw new Error("Checkout origin differs from configuration");
  signal.throwIfAborted();
  if (!sync) {
    item.remote = await inspectRemote(
      {
        path: repo.repoPath,
        origin: repo.spec.originUrl,
        branch: repo.branch || null,
        head: repo.currentCommit,
        tracking: repo.tracking,
      },
      signal,
    );
    item.message = "Checked origin";
    return;
  }
  if (repo.dirty) return skip(item, "Working tree has local changes");
  if (!isDeepStrictEqual(getSourceRepositorySpec(sourceId), repo.spec))
    throw new Error("Source settings changed");
  const job = startSourceRepositoryPull(sourceId);
  const active = getActiveJob("source", sourceId);
  if (!active || active.jobId !== job.id)
    throw new Error("Source job is no longer active");
  signal.addEventListener("abort", active.cancel, { once: true });
  try {
    await active.completion;
  } finally {
    signal.removeEventListener("abort", active.cancel);
  }
  const result = getSourceRepositoryOperationJob(sourceId);
  if (result?.id !== job.id) throw new Error("Source job was replaced");
  if (result.status === "canceled") {
    item.status = "canceled";
    item.message = "Canceled";
    return;
  }
  if (result.status !== "succeeded")
    throw new Error(result.error ?? "Source update failed");
  item.message = result.output ?? "Synced";
  item.after = (await getSourceRepositoryStatus(sourceId)).currentCommit;
}

async function publisher(
  item: SourceBatchItem,
  spec: SourcePublisher,
  sync: boolean,
  signal: AbortSignal,
) {
  const repo = await publisherStatus(spec, false);
  if (repo.state === "missing") return skip(item, "Not cloned");
  if (!repo.commit) throw new Error(repo.error ?? "Invalid publisher");
  item.before = repo.commit;
  const checkout = {
    path: repo.repoPath,
    origin: repo.origin,
    branch: repo.branch,
    head: repo.commit,
    tracking: "publisher" as const,
  };
  if (!sync) {
    item.remote = await inspectRemote(checkout, signal);
    item.message = "Checked origin";
    return;
  }
  if (repo.state === "dirty")
    return skip(item, "Working tree has local changes");
  if (repo.branch !== "main")
    return skip(item, "Keep the selected branch. Switch to main to sync.");
  item.message = await syncCheckout(checkout, { signal }, async (target) => {
    await publisherIndex(
      repo.repoPath,
      target,
      spec.series.component,
      spec.series,
    );
  });
  item.after = (await publisherStatus(spec, false)).commit;
}

function targets(request: SourceBatchRequest, publishers: SourcePublisher[]) {
  if ("component" in request)
    return [row(engineSource(request.component), request.directory)];
  if (request.directory) {
    const spec = publishers.find((p) => p.directory === request.directory);
    if (!spec) throw new Error("Unknown publisher");
    return [row(engineSource(spec.series.component), spec.directory)];
  }
  if ("sourceId" in request && request.sourceId)
    return [row(getSourceRepositoryDefinition(request.sourceId).id, null)];
  return [
    ...listSourceRepositoryDefinitions().map((d) => row(d.id, null)),
    ...publishers.map((s) =>
      row(engineSource(s.series.component), s.directory),
    ),
  ];
}

export function startSourceBatch(request: SourceBatchRequest) {
  if (getActiveJob(domain))
    throw new Error("A source batch is already running");
  const publishers = sourcePublishers();
  const items = targets(request, publishers);
  const controller = new AbortController();
  const { signal } = controller;
  const { action } = request;
  const job = jobs.insert({
    id: newId(),
    action,
    items,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: "running",
    error: null,
    cancelRequested: false,
  });
  const run = async (item: SourceBatchItem) => {
    try {
      signal.throwIfAborted();
      item.status = "running";
      item.message =
        action === "check" ? "Reading refs from origin" : "Working";
      jobs.patch(job.id, { items });
      if (!item.directory) await engine(item, action === "sync", signal);
      else {
        const key = "publisher:" + item.directory;
        assertSourceContentCanChange(key);
        await withSourceRepositoryOperation(key, action, async () => {
          if ("component" in request) {
            const series = await attachPublisher(request, signal);
            item.message = "Registered " + series;
          } else if (request.action === "forget") {
            forgetPublisher(request.directory, request.seriesId);
            item.message = "Removed registration. Files retained.";
          } else {
            const spec = publishers.find(
              (p) => p.directory === item.directory,
            )!;
            if (!sourcePublishers().some((p) => isDeepStrictEqual(p, spec)))
              throw new Error("Publisher settings changed");
            await publisher(item, spec, action === "sync", signal);
          }
        });
      }
      if (item.status === "running") item.status = "succeeded";
    } catch (err) {
      item.status = signal.aborted ? "canceled" : "failed";
      item.message = signal.aborted ? "Canceled" : sourceError(err);
    }
    jobs.patch(job.id, { items });
  };
  const completion = mapWithConcurrency(items, 3, run).then(() => {
    const failed = items.filter((i) => i.status === "failed").length;
    jobs.patch(job.id, {
      items,
      status:
        signal.aborted || items.some((i) => i.status === "canceled")
          ? "canceled"
          : failed
            ? "failed"
            : "succeeded",
      error: failed ? "One or more repositories failed" : null,
      finishedAt: new Date().toISOString(),
    });
  });
  registerActiveJob({
    domain,
    jobId: job.id,
    completion,
    cancel: () => {
      jobs.patch(job.id, { cancelRequested: true });
      controller.abort();
    },
  });
  return job;
}
