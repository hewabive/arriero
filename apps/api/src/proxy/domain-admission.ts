import type {
  ApiProxySchedulerPlanRequest,
  ApiProxyTargetPlanInput,
  Instance,
} from "@arriero/core";
import { parseInstanceConcurrencyLimit } from "@arriero/core";

import type {
  DomainAdmissionContext,
  DomainAdmissionDecision,
  DomainHolderView,
} from "./domain-coordinator.js";
import { planApiProxyRequest } from "./scheduler.js";

function runsOnInstance(
  holder: DomainHolderView,
  instanceId: string | null | undefined,
): boolean {
  return (
    holder.running &&
    holder.instanceId !== undefined &&
    holder.instanceId === instanceId
  );
}

function servesTarget(
  holder: DomainHolderView,
  target: ApiProxyTargetPlanInput,
): boolean {
  return (
    runsOnInstance(holder, target.instanceId) &&
    (!target.capabilities.modelLoadUnload ||
      !target.model ||
      target.model === holder.model)
  );
}

function occupies(
  holder: DomainHolderView,
  target: ApiProxyTargetPlanInput,
): boolean {
  return (
    holder.running &&
    (holder.targetId === target.id || servesTarget(holder, target))
  );
}

type PlacedHolder = DomainHolderView & { servesKnownTarget: boolean };

function overlayHolderState(
  target: ApiProxyTargetPlanInput,
  holders: PlacedHolder[],
): ApiProxyTargetPlanInput {
  const neighbors = holders.filter((holder) =>
    runsOnInstance(holder, target.instanceId),
  );
  const priority = Math.max(
    target.priority,
    ...neighbors.map((holder) => holder.priority),
  );
  const busy =
    holders.some((holder) => occupies(holder, target)) ||
    neighbors.some((holder) => !holder.servesKnownTarget);
  const suspended = holders.some(
    (holder) => !holder.running && holder.targetId === target.id,
  );
  if (!target.runtime || (!busy && !suspended)) {
    return { ...target, priority };
  }
  return {
    ...target,
    priority,
    runtime: {
      ...target.runtime,
      state: busy ? "ready" : "unloaded",
      activeRequests: busy ? Math.max(1, target.runtime.activeRequests) : 0,
    },
  };
}

/** @deprecated Use the descriptor-driven parseInstanceConcurrencyLimit. */
export function parseInstanceParallelLimit(
  args: Instance["args"],
): number | undefined {
  return parseInstanceConcurrencyLimit({ kind: "llama-server", args });
}

export function buildDomainAdmissionDecider(input: {
  candidateTargetId: string;
  candidatePriority: number;
  planRequest: ApiProxySchedulerPlanRequest;
  parallelLimit?: number | undefined;
  allowBusyEviction: boolean;
}): (context: DomainAdmissionContext) => DomainAdmissionDecision {
  const { candidateTargetId, candidatePriority, planRequest, parallelLimit } =
    input;
  const targetsById = new Map(
    planRequest.targets.map((target) => [target.id, target]),
  );

  return (context) => {
    if (parallelLimit !== undefined) {
      const sameTargetHolders = context.holders.filter(
        (holder) => holder.running && holder.targetId === candidateTargetId,
      ).length;
      if (sameTargetHolders >= parallelLimit) {
        return { type: "wait" };
      }
    }

    if (
      context.holders.some(
        (holder) => holder.running && holder.priority > candidatePriority,
      )
    ) {
      return { type: "wait" };
    }

    const holders = context.holders.map((holder) => {
      const target = targetsById.get(holder.targetId);
      const placed = {
        ...holder,
        instanceId: holder.instanceId ?? target?.instanceId ?? undefined,
        model: holder.model ?? target?.model,
      };
      return {
        ...placed,
        servesKnownTarget: planRequest.targets.some((known) =>
          servesTarget(placed, known),
        ),
      };
    });
    const targets = planRequest.targets.map((target) =>
      target.id === candidateTargetId
        ? target
        : overlayHolderState(target, holders),
    );

    const plan = planApiProxyRequest(
      { ...planRequest, targets, requestedTargetId: candidateTargetId },
      { allowBusyEviction: input.allowBusyEviction },
    );

    if (!plan.ok) {
      return { type: "wait" };
    }
    if (plan.preemptTargetIds.length === 0) {
      return { type: "admit" };
    }

    const victims = targets.filter((target) =>
      plan.preemptTargetIds.includes(target.id),
    );
    const leaseIds = holders
      .filter((holder) => victims.some((victim) => occupies(holder, victim)))
      .map((holder) => holder.leaseId);
    if (leaseIds.length === 0) {
      return { type: "wait" };
    }
    return { type: "preempt", leaseIds };
  };
}
