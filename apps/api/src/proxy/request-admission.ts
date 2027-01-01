import {
  parseInstanceConcurrencyLimit,
  type ApiProxySchedulerPlanRequest,
  type ApiProxyTargetRecord,
} from "@arriero/core";
import { getInstance } from "../instances/repository.js";
import { logger } from "../logger.js";
import { configuredPolicy } from "../process/runtime-endpoint.js";
import { startAsyncIntervalLoop } from "../utils/interval-loop.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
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

const memoryWaiters = new Map<
  RefreshWaiter,
  ApiProxyTargetRecord | undefined
>();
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
    [...memoryWaiters].map(async ([refresh, extraTarget]) => {
      const snapshot = await (extraTarget
        ? read(extraTarget)
        : (shared ??= read()));
      if (memoryWaiters.has(refresh)) refresh(snapshot);
    }),
  );
  computeDomainCoordinator.scheduleAdmission();
}

function watchMemory(
  extraTarget: ApiProxyTargetRecord | undefined,
  refresh: RefreshWaiter,
) {
  memoryWaiters.set(refresh, extraTarget);
  stopRefresh ??= startAsyncIntervalLoop(refreshMemoryWaiters, {
    intervalMs: 500,
    onError: (err) => logger.warn({ err }, "memory queue refresh failed"),
  });
  return () => {
    memoryWaiters.delete(refresh);
    if (!memoryWaiters.size) {
      stopRefresh?.();
      stopRefresh = undefined;
    }
  };
}

export class MemoryPlanBlockedError extends Error {}

export function requestAdmission(
  context: Awaited<ReturnType<typeof buildApiProxyPlanContext>>,
  target: Pick<ApiProxyTargetRecord, "id" | "priority" | "preemptible">,
  mode: "resumable" | "plain" | "fusion",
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

  async function acquire(
    continuation: boolean,
    signal: AbortSignal | undefined,
  ) {
    const lease = {
      domains,
      slots,
      targetId: target.id,
      priority: target.priority,
      preemptible,
      continuation,
      signal,
    };
    if (preview.plan.ok) {
      if (!slots && !domains.length) return null;
      return computeDomainCoordinator.acquire({
        ...lease,
        decide: buildDecider(planRequest),
      });
    }
    if (!domains.length || !context.canWaitForMemory)
      throw new MemoryPlanBlockedError(
        preview.plan.blockingReason ?? "scheduler blocked the request",
      );

    const invalid = new AbortController();
    let decide: ReturnType<typeof buildDecider> | null = null;
    const unsubscribe = watchMemory(
      context.extraTarget,
      ({ request, runtime }) => {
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
        decide = plan.ok ? buildDecider(updated) : null;
      },
    );
    try {
      return await computeDomainCoordinator.acquire({
        ...lease,
        signal: signal
          ? AbortSignal.any([signal, invalid.signal])
          : invalid.signal,
        decide: (state) => decide?.(state) ?? { type: "wait" },
      });
    } catch (error) {
      invalid.signal.throwIfAborted();
      throw error;
    } finally {
      unsubscribe();
    }
  }
  return { domains, preemptible, acquire, preview: () => preview };
}
