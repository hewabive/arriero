import { isDeepStrictEqual } from "node:util";

import {
  parseInstanceConcurrencyLimit,
  type ApiProxySchedulerPlan,
  type ApiProxySchedulerPlanRequest,
  type ApiProxyTargetRecord,
} from "@arriero/core";
import { getInstance } from "../instances/repository.js";
import { logger } from "../logger.js";
import { configuredPolicy } from "../process/runtime-endpoint.js";
import {
  createAsyncIntervalLoop,
  type AsyncIntervalLoop,
} from "../utils/interval-loop.js";
import {
  computeDomainCoordinator,
  MemoryPlanBlockedError,
  type DomainLeaseMemory,
  type MemoryWatcher,
} from "./domain-coordinator.js";
import { requestComputeDomains } from "./resource-domains.js";
import {
  proxyEngineGates,
  requestLeasePreemptible,
} from "./engine-capabilities.js";
import { buildDomainAdmissionDecider } from "./domain-admission.js";
import {
  type buildApiProxyPlanContext,
  buildApiProxyPlanRequest,
} from "./idle-maintenance.js";
import {
  blockedPlanReason,
  displacingActions,
  fitsAfterIdleUnload,
  fitsWithoutOtherResidents,
  planApiProxyRequest,
} from "./scheduler.js";

type RefreshWaiter = (
  snapshot: Awaited<ReturnType<typeof buildApiProxyPlanRequest>>,
) => void;

type MemoryWaiter = {
  refresh: RefreshWaiter;
  extraTarget: ApiProxyTargetRecord | undefined;
  invalidated: boolean;
};

const memoryWaiters = new Set<MemoryWaiter>();
let refreshLoop: AsyncIntervalLoop | undefined;
let refreshScheduled = false;

function requestRefresh() {
  if (refreshScheduled) return;
  refreshScheduled = true;
  queueMicrotask(() => {
    refreshScheduled = false;
    refreshLoop?.runNow();
  });
}

function waitersByExtraTarget(): MemoryWaiter[][] {
  const groups = new Map<string | undefined, MemoryWaiter[]>();
  for (const waiter of memoryWaiters) {
    const key = waiter.extraTarget && JSON.stringify(waiter.extraTarget);
    const group = groups.get(key);
    if (group) group.push(waiter);
    else groups.set(key, [waiter]);
  }
  return [...groups.values()];
}

async function refreshMemoryWaiters() {
  await Promise.all(
    waitersByExtraTarget().map(async (waiters) => {
      for (const waiter of waiters) waiter.invalidated = false;
      const snapshot = await buildApiProxyPlanRequest({
        mode: "request",
        residency: "prompt",
        extraTarget: waiters[0]?.extraTarget,
      });
      for (const waiter of waiters) {
        if (!waiter.invalidated && memoryWaiters.has(waiter))
          waiter.refresh(snapshot);
      }
      computeDomainCoordinator.scheduleAdmission();
    }),
  );
}

function watchMemory(
  extraTarget: ApiProxyTargetRecord | undefined,
  refresh: RefreshWaiter,
): MemoryWatcher {
  const waiter = { refresh, extraTarget, invalidated: false };
  memoryWaiters.add(waiter);
  refreshLoop ??= createAsyncIntervalLoop(refreshMemoryWaiters, {
    intervalMs: 500,
    duringDrain: () => true,
    onError: (err) => logger.warn({ err }, "memory queue refresh failed"),
  });
  return {
    refresh: (discardPendingRead) => {
      if (discardPendingRead) waiter.invalidated = true;
      requestRefresh();
    },
    stop: () => {
      memoryWaiters.delete(waiter);
      if (!memoryWaiters.size) {
        refreshLoop?.stop();
        refreshLoop = undefined;
      }
    },
  };
}

function admissionMemory(
  instanceId: string,
  request: ApiProxySchedulerPlanRequest,
  plan: ApiProxySchedulerPlan,
  evictableWhenIdle: Set<string>,
): Omit<DomainLeaseMemory, "watch"> {
  const idlePlan = plan.ok
    ? plan
    : planApiProxyRequest({
        ...request,
        targets: request.targets.map((target) =>
          target.runtime?.activeRequests && evictableWhenIdle.has(target.id)
            ? {
                ...target,
                preemptible: true,
                runtime: { ...target.runtime, activeRequests: 0 },
              }
            : target,
        ),
      });
  const candidate = request.targets.find(
    (t) => t.id === request.requestedTargetId,
  );
  return {
    instanceId,
    model: candidate?.model,
    residency: candidate?.runtime?.state === "ready" ? "resident" : "cold",
    displacedInstances: displacedInstances(idlePlan),
    canDrainBy: (deadline) =>
      idlePlan.ok || fitsAfterIdleUnload(request, deadline),
  };
}

function displacedInstances(plan: ApiProxySchedulerPlan) {
  return new Set(
    displacingActions(plan).flatMap((action) => action.instanceId ?? []),
  );
}

export function requestAdmission(
  context: Awaited<ReturnType<typeof buildApiProxyPlanContext>>,
  target: Pick<ApiProxyTargetRecord, "id" | "priority" | "preemptible">,
  mode: "resumable" | "plain" | "fusion",
  requestId?: string,
) {
  const { request: planRequest } = context;
  let preview = context.preview;
  const candidate = planRequest.targets.find((t) => t.id === target.id);
  const instance = candidate?.instanceId
    ? getInstance(candidate.instanceId)
    : null;
  const engine = proxyEngineGates(instance);
  const domains = engine.requestLease
    ? requestComputeDomains(candidate?.draws ?? [], planRequest.pools)
    : [];
  const limit = instance && configuredPolicy(instance)?.concurrencyLimit;
  const slots =
    instance && limit ? { instance: instance.name, limit } : undefined;
  const preemptible =
    mode === "resumable" &&
    engine.streamResume &&
    domains.length > 0 &&
    requestLeasePreemptible(instance, target.preemptible);
  const parallelLimit =
    instance && mode !== "fusion"
      ? parseInstanceConcurrencyLimit(instance)
      : undefined;
  const buildDecider = (request: ApiProxySchedulerPlanRequest) =>
    buildDomainAdmissionDecider({
      candidateTargetId: target.id,
      candidatePriority: target.priority,
      planRequest: request,
      parallelLimit,
      allowBusyEviction: mode === "fusion",
    });

  const invalid = new AbortController();
  let decide = buildDecider(planRequest);
  const memory: DomainLeaseMemory | undefined =
    instance && domains.length
      ? {
          ...admissionMemory(
            instance.name,
            planRequest,
            preview.plan,
            context.evictableWhenIdle,
          ),
          watch: () => watchMemory(context.extraTarget, refresh),
        }
      : undefined;

  function refresh({
    request,
    runtime,
    evictableWhenIdle,
  }: Parameters<RefreshWaiter>[0]) {
    const current = request.targets.find((t) => t.id === target.id);
    const currentDomains = requestComputeDomains(
      current?.draws ?? [],
      request.pools,
    );
    if (
      current?.instanceId !== candidate?.instanceId ||
      !isDeepStrictEqual(currentDomains, domains)
    ) {
      invalid.abort(
        new MemoryPlanBlockedError(
          "target or memory pools changed while queued",
        ),
      );
      return;
    }
    const updated = { ...request, requestedTargetId: target.id };
    const plan = planApiProxyRequest(updated);
    if (!plan.ok && !fitsWithoutOtherResidents(updated)) {
      invalid.abort(new MemoryPlanBlockedError(blockedPlanReason(plan)));
      return;
    }
    preview = { checkedAt: request.now, runtime: runtime.snapshot, plan };
    decide = buildDecider(updated);
    if (memory)
      Object.assign(
        memory,
        admissionMemory(memory.instanceId, updated, plan, evictableWhenIdle),
      );
  }

  function updatePlan(plan: ApiProxySchedulerPlan) {
    if (memory && plan.ok) memory.displacedInstances = displacedInstances(plan);
  }

  async function acquire(
    continuation: boolean,
    signal: AbortSignal | undefined,
  ) {
    if (!preview.plan.ok && (!domains.length || !context.canWaitForMemory)) {
      throw new MemoryPlanBlockedError(blockedPlanReason(preview.plan));
    }
    if (!slots && !domains.length) return null;
    return computeDomainCoordinator.acquire({
      domains,
      slots,
      requestId,
      memory,
      targetId: target.id,
      priority: target.priority,
      preemptible,
      continuation,
      signal: signal
        ? AbortSignal.any([signal, invalid.signal])
        : invalid.signal,
      decide: (state) => {
        if (!preview.plan.ok && mode !== "fusion") return { type: "wait" };
        return decide(state);
      },
    });
  }
  return {
    domains,
    extraTarget: context.extraTarget,
    updatePlan,
    preemptible,
    acquire,
    preview: () => preview,
  };
}
