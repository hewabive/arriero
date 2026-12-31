import {
  parseInstanceConcurrencyLimit,
  type ApiProxySchedulerPlanRequest,
  type ApiProxyTargetRecord,
} from "@arriero/core";
import { getInstance } from "../instances/repository.js";
import { configuredPolicy } from "../process/runtime-endpoint.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { requestComputeDomains } from "./resource-domains.js";
import {
  proxyEngineGates,
  requestLeasePreemptible,
} from "./engine-capabilities.js";
import { buildDomainAdmissionDecider } from "./domain-admission.js";

export function requestAdmission(
  planRequest: ApiProxySchedulerPlanRequest,
  target: Pick<ApiProxyTargetRecord, "id" | "priority" | "preemptible">,
  mode: "resumable" | "plain" | "fusion",
) {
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
  return {
    domains,
    preemptible,
    acquire(continuation: boolean, signal: AbortSignal | undefined) {
      if (!slots && !domains.length) return null;
      return computeDomainCoordinator.acquire({
        domains,
        slots,
        targetId: target.id,
        priority: target.priority,
        preemptible,
        continuation,
        signal,
        decide: buildDomainAdmissionDecider({
          candidateTargetId: target.id,
          candidatePriority: target.priority,
          planRequest,
          parallelLimit:
            instance && mode !== "fusion"
              ? parseInstanceConcurrencyLimit(instance)
              : undefined,
        }),
      });
    },
  };
}
