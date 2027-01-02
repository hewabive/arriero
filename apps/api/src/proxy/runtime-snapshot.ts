import type {
  ApiEndpointRecord,
  ApiProxyTargetRecord,
  Instance,
} from "@arriero/core";

import { listInstances } from "../instances/repository.js";
import { residentMemory } from "../process/runtime-endpoint.js";
import { startAsyncIntervalLoop } from "../utils/interval-loop.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { apiProxyInflight } from "./inflight.js";
import { getApiEndpointById } from "./endpoints.js";
import {
  getResidencyHealth,
  knownResidencyHealth,
  readInstanceHealth,
  refreshResidencyHealth,
  type ResidencyFreshness,
} from "./instance-health-cache.js";
import {
  listApiProxyRuntimeMetadata,
  listApiProxyTargets,
} from "./repository.js";
import { collectRemoteTargetHealth } from "./remote-health.js";
import {
  collectRemoteDelegatedInflight,
  mergeDelegatedInflight,
} from "./remote-inflight.js";
import {
  mayHoldUnseenModel,
  unclaimedRouterModelTargets,
} from "./router-residents.js";
import { buildApiProxyRuntimeSnapshot } from "./runtime.js";
import { targetsByInstanceId } from "./targets.js";

export async function getApiProxyRuntimeSnapshot(options?: {
  extraTarget?: ApiProxyTargetRecord | undefined;
  purpose?: "diagnostics" | "listing" | "scheduling" | undefined;
  residency?: "cached" | "prompt" | undefined;
  requestedTargetId?: string | undefined;
  forExecution?: boolean | undefined;
}) {
  const purpose = options?.purpose ?? "diagnostics";
  const diagnostics = purpose === "diagnostics";
  const scheduling = purpose === "scheduling";
  const baseTargets = listApiProxyTargets();
  const candidate = options?.extraTarget ?? null;
  const targets =
    candidate && !baseTargets.some((target) => target.id === candidate.id)
      ? [...baseTargets, candidate]
      : baseTargets;
  const instances = listInstances();
  const endpoints = targets
    .map((target) => getApiEndpointById(target.endpointId, instances))
    .filter((endpoint): endpoint is ApiEndpointRecord => Boolean(endpoint));
  const peers = instances;
  const ownersByInstanceId = targetsByInstanceId(targets, instances, endpoints);
  const targetInstances = instances.filter((instance) =>
    ownersByInstanceId.has(instance.name),
  );
  const ownersOf = ({ name }: Instance) => ownersByInstanceId.get(name) ?? [];
  const requested = targetInstances.find((instance) =>
    ownersOf(instance).some(({ id }) => id === options?.requestedTargetId),
  );
  const swapPools = new Set(
    requested && options?.forExecution
      ? residentMemory(requested).map(({ poolId }) => poolId)
      : [],
  );
  const residencyRead = (
    instance: Instance,
  ): { freshness: ResidencyFreshness; startedAfter: number } => {
    const verifyModels =
      ownersOf(instance).some(({ model }) => model) &&
      residentMemory(instance).some(({ poolId }) => swapPools.has(poolId));
    if (verifyModels) {
      const requireAnswer =
        instance === requested ||
        mayHoldUnseenModel(instance, knownResidencyHealth(instance));
      return {
        freshness: requireAnswer ? "live" : "prompt",
        startedAfter: performance.now(),
      };
    }
    const neighbor = options?.requestedTargetId && instance !== requested;
    return {
      freshness: options?.residency ?? (neighbor ? "prompt" : "live"),
      startedAfter: computeDomainCoordinator.releasedAt(instance.name),
    };
  };
  const readHealth = (instance: Instance) => {
    if (diagnostics) return readInstanceHealth(instance, { peers });
    const { freshness, startedAfter } = residencyRead(instance);
    return getResidencyHealth(instance, peers, freshness, startedAfter);
  };
  const activeTargetIds = apiProxyInflight.activeTargetIds();
  const [readingEntries, remote, delegatedInflight] = await Promise.all([
    Promise.all(
      targetInstances.map(
        async (instance) =>
          [instance.name, await readHealth(instance)] as const,
      ),
    ),
    collectRemoteTargetHealth({ targets, endpoints, cacheOnly: !diagnostics }),
    collectRemoteDelegatedInflight({
      targets: targets.filter((target) => activeTargetIds.has(target.id)),
      endpoints,
      cacheOnly: !diagnostics,
    }),
  ]);

  const healthByInstanceId = new Map(
    readingEntries.map(([id, reading]) => [id, reading.health]),
  );
  const observedTargets = scheduling
    ? [
        ...targets,
        ...unclaimedRouterModelTargets({
          ownersByInstanceId,
          instances,
          healthByInstanceId,
        }),
      ]
    : targets;

  return {
    targets: observedTargets,
    readings: new Map(readingEntries),
    snapshot: buildApiProxyRuntimeSnapshot({
      checkedAt: new Date().toISOString(),
      targets: observedTargets,
      endpoints,
      instances,
      healthByInstanceId,
      remoteManagedTargetIds: remote.remoteManagedTargetIds,
      remoteHealthByTargetId: remote.healthByTargetId,
      metadataByTargetId: listApiProxyRuntimeMetadata(),
      busyTargetIds: computeDomainCoordinator.busyTargetIds(),
      inflightByTargetId: mergeDelegatedInflight(
        apiProxyInflight.snapshotByTarget(
          scheduling ? computeDomainCoordinator.waitingRequestIds() : undefined,
        ),
        delegatedInflight,
      ),
      recentSlotActivity: apiProxyInflight.recentSlotActivity(),
      continuationHoldTargetIds: apiProxyInflight.continuationHoldTargetIds(),
    }),
  };
}

const SNAPSHOT_CACHE_TTL_MS = 2000;

type ApiProxyRuntimeSnapshotResult = Awaited<
  ReturnType<typeof getApiProxyRuntimeSnapshot>
>;

let cachedSnapshot: {
  at: number;
  value: ApiProxyRuntimeSnapshotResult;
} | null = null;
let pendingSnapshot: Promise<ApiProxyRuntimeSnapshotResult> | null = null;

export async function getCachedApiProxyRuntimeSnapshot(): Promise<ApiProxyRuntimeSnapshotResult> {
  const now = performance.now();
  if (cachedSnapshot && now - cachedSnapshot.at < SNAPSHOT_CACHE_TTL_MS) {
    return cachedSnapshot.value;
  }
  if (pendingSnapshot) {
    return pendingSnapshot;
  }
  pendingSnapshot = (async () => {
    try {
      const value = await getApiProxyRuntimeSnapshot({
        purpose: "listing",
        residency: "cached",
      });
      cachedSnapshot = { at: performance.now(), value };
      return value;
    } finally {
      pendingSnapshot = null;
    }
  })();
  return pendingSnapshot;
}

const RUNTIME_RECONCILE_INTERVAL_MS = 1000;

async function reconcileRuntimeState(): Promise<void> {
  const targets = listApiProxyTargets();
  const instances = listInstances();
  const endpoints = targets
    .map((target) => getApiEndpointById(target.endpointId, instances))
    .filter((endpoint): endpoint is ApiEndpointRecord => Boolean(endpoint));
  const ownersByInstanceId = targetsByInstanceId(targets, instances, endpoints);
  const targetInstances = instances.filter((instance) =>
    ownersByInstanceId.has(instance.name),
  );
  const activeTargetIds = apiProxyInflight.activeTargetIds();
  await Promise.all([
    refreshResidencyHealth(targetInstances, instances),
    collectRemoteTargetHealth({ targets, endpoints }),
    collectRemoteDelegatedInflight({
      targets: targets.filter((target) => activeTargetIds.has(target.id)),
      endpoints,
    }),
  ]);
}

export function startApiProxyRuntimeReconcileLoop(options?: {
  intervalMs?: number | undefined;
  onError?: ((error: unknown) => void) | undefined;
}): () => void {
  return startAsyncIntervalLoop(reconcileRuntimeState, {
    intervalMs: options?.intervalMs ?? RUNTIME_RECONCILE_INTERVAL_MS,
    immediate: true,
    onError: options?.onError,
  });
}
