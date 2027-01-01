import {
  parseInstanceConcurrencyLimit,
  type ApiProxySchedulerPlan,
  type ApiProxySchedulerPlanRequest,
  type ApiProxyTargetRecord,
} from "@arriero/core";
import { getInstance } from "../instances/repository.js";
import { logger } from "../logger.js";
import { configuredPolicy } from "../process/runtime-endpoint.js";
import { startAsyncIntervalLoop } from "../utils/interval-loop.js";
import {
  computeDomainCoordinator,
  type DomainLeaseMemory,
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
import { fitsWithoutOtherResidents, planApiProxyRequest } from "./scheduler.js";

type RefreshWaiter = (
  snapshot: Awaited<ReturnType<typeof buildApiProxyPlanRequest>>,
) => void;

const memoryWaiters = new Set<{
  refresh: RefreshWaiter;
  extraTarget: ApiProxyTargetRecord | undefined;
}>();
let stopRefresh: (() => void) | undefined;

async function refreshMemoryWaiters() {
  const read = (extraTarget?: ApiProxyTargetRecord) =>
    buildApiProxyPlanRequest({
      mode: "request",
      residency: "prompt",
      extraTarget,
    });
  let shared: ReturnType<typeof read> | undefined;
  await Promise.all(
    [...memoryWaiters].map(async (waiter) => {
      const { refresh, extraTarget } = waiter;
      const snapshot = await (extraTarget
        ? read(extraTarget)
        : (shared ??= read()));
      if (memoryWaiters.has(waiter)) refresh(snapshot);
    }),
  );
  computeDomainCoordinator.scheduleAdmission();
}

function watchMemory(
  extraTarget: ApiProxyTargetRecord | undefined,
  refresh: RefreshWaiter,
) {
  const waiter = { refresh, extraTarget };
  memoryWaiters.add(waiter);
  stopRefresh ??= startAsyncIntervalLoop(refreshMemoryWaiters, {
    intervalMs: 500,
    duringDrain: () => memoryWaiters.size > 0,
    onError: (err) => logger.warn({ err }, "memory queue refresh failed"),
  });
  return () => {
    memoryWaiters.delete(waiter);
    if (!memoryWaiters.size) {
      stopRefresh?.();
      stopRefresh = undefined;
    }
  };
}

function admissionMemory(
  instanceId: string,
  request: ApiProxySchedulerPlanRequest,
  plan: ApiProxySchedulerPlan,
  evictableWhenIdle: Set<string>,
): DomainLeaseMemory {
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
    residency: candidate?.runtime?.state === "ready" ? "resident" : "cold",
    displacedInstances: displacedInstances(idlePlan),
  };
}

function displacedInstances(plan: ApiProxySchedulerPlan) {
  const instances = new Set<string>();
  for (const action of plan.actions) {
    if (
      action.instanceId &&
      action.targetId !== plan.requestedTargetId &&
      (action.type === "stop-instance" || action.type === "unload-model")
    ) {
      instances.add(action.instanceId);
    }
  }
  return instances;
}

export class MemoryPlanBlockedError extends Error {}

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
    });

  const memory =
    instance && domains.length
      ? admissionMemory(
          instance.name,
          planRequest,
          preview.plan,
          context.evictableWhenIdle,
        )
      : undefined;

  function updatePlan(plan: ApiProxySchedulerPlan) {
    if (memory && plan.ok) memory.displacedInstances = displacedInstances(plan);
  }

  async function acquire(
    continuation: boolean,
    signal: AbortSignal | undefined,
  ) {
    if (!preview.plan.ok && (!domains.length || !context.canWaitForMemory)) {
      throw new MemoryPlanBlockedError(
        preview.plan.blockingReason ?? "scheduler blocked the request",
      );
    }
    if (!slots && !domains.length) return null;
    const invalid = new AbortController();
    let decide = buildDecider(planRequest);
    const refresh: RefreshWaiter = ({
      request,
      runtime,
      evictableWhenIdle,
    }) => {
      const current = request.targets.find((t) => t.id === target.id);
      const currentDomains = requestComputeDomains(
        current?.draws ?? [],
        request.pools,
      );
      if (
        current?.instanceId !== candidate?.instanceId ||
        domains.length !== currentDomains.length ||
        domains.some((domain, index) => domain !== currentDomains[index])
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
        invalid.abort(
          new MemoryPlanBlockedError(
            plan.blockingReason ?? "scheduler blocked the request",
          ),
        );
        return;
      }
      preview = { checkedAt: request.now, runtime: runtime.snapshot, plan };
      decide = buildDecider(updated);
      if (memory)
        Object.assign(
          memory,
          admissionMemory(memory.instanceId, updated, plan, evictableWhenIdle),
        );
    };
    try {
      return await computeDomainCoordinator.acquire({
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
        watchWhileWaiting: memory
          ? () => watchMemory(context.extraTarget, refresh)
          : undefined,
      });
    } catch (error) {
      invalid.signal.throwIfAborted();
      throw error;
    }
  }
  return { domains, updatePlan, preemptible, acquire, preview: () => preview };
}
