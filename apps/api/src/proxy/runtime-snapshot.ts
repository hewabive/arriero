import type { ApiEndpointRecord, ApiProxyTargetRecord } from "@arriero/core";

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
import { resolveApiProxyTarget } from "./targets.js";

export async function getApiProxyRuntimeSnapshot(options?: {
  extraTarget?: ApiProxyTargetRecord | undefined;
  purpose?: "diagnostics" | "scheduling" | undefined;
  excludeWaiters?: boolean;
  residency?: "cached" | "prompt" | undefined;
  requestedTargetId?: string | undefined;
  unclaimedRouterModels?: boolean;
  forExecution?: boolean | undefined;
}) {
  const diagnostics = (options?.purpose ?? "diagnostics") === "diagnostics";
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
  const targetInstanceIds = new Set<string>();
  const modelInstanceIds = new Set<string>();
  let requestedInstanceId: string | null = null;
  for (const target of targets) {
    const { instanceId } = resolveApiProxyTarget(target, instances, endpoints);
    if (!instanceId) continue;
    targetInstanceIds.add(instanceId);
    if (target.model) modelInstanceIds.add(instanceId);
    if (target.id === options?.requestedTargetId)
      requestedInstanceId = instanceId;
  }
  const targetInstances = instances.filter((instance) =>
    targetInstanceIds.has(instance.name),
  );
  const requested =
    options?.forExecution &&
    targetInstances.find((instance) => instance.name === requestedInstanceId);
  const pools = new Set(
    requested ? residentMemory(requested).map(({ poolId }) => poolId) : [],
  );
  const freshnessOf = (instanceId: string): ResidencyFreshness => {
    if (options?.residency) return options.residency;
    return options?.requestedTargetId && instanceId !== requestedInstanceId
      ? "prompt"
      : "live";
  };
  const activeTargetIds = apiProxyInflight.activeTargetIds();
  const [readingEntries, remote, delegatedInflight] = await Promise.all([
    Promise.all(
      targetInstances.map(async (instance) => {
        const verify =
          pools.size > 0 &&
          modelInstanceIds.has(instance.name) &&
          mayHoldUnseenModel(instance, knownResidencyHealth(instance)) &&
          residentMemory(instance).some(({ poolId }) => pools.has(poolId));
        return [
          instance.name,
          diagnostics
            ? await readInstanceHealth(instance, { peers })
            : await getResidencyHealth(
                instance,
                peers,
                verify ? "live" : freshnessOf(instance.name),
                verify
                  ? performance.now()
                  : computeDomainCoordinator.releasedAt(instance.name),
              ),
        ] as const;
      }),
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
  const observedTargets = options?.unclaimedRouterModels
    ? [
        ...targets,
        ...unclaimedRouterModelTargets({
          targets,
          instances,
          endpoints,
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
          options?.excludeWaiters
            ? computeDomainCoordinator.waitingRequestIds()
            : undefined,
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
        purpose: "scheduling",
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
  const targetInstanceIds = new Set(
    targets
      .map(
        (target) =>
          resolveApiProxyTarget(target, instances, endpoints).instanceId,
      )
      .filter((instanceId): instanceId is string => Boolean(instanceId)),
  );
  const targetInstances = instances.filter((instance) =>
    targetInstanceIds.has(instance.name),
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
