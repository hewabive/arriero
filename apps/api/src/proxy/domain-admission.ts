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
import { displacingActions, planApiProxyRequest } from "./scheduler.js";

function overlayHolderState(
  target: ApiProxyTargetPlanInput,
  holder: DomainHolderView,
): ApiProxyTargetPlanInput {
  if (!target.runtime) {
    return target;
  }
  if (holder.running) {
    return {
      ...target,
      runtime: {
        ...target.runtime,
        state: "ready",
        activeRequests: Math.max(1, target.runtime.activeRequests),
      },
    };
  }
  return {
    ...target,
    runtime: { ...target.runtime, state: "unloaded", activeRequests: 0 },
  };
}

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

function withHolderPriority(
  target: ApiProxyTargetPlanInput,
  holders: DomainHolderView[],
): ApiProxyTargetPlanInput {
  const priorities = holders
    .filter((holder) => runsOnInstance(holder, target.instanceId))
    .map((holder) => holder.priority);
  return { ...target, priority: Math.max(target.priority, ...priorities) };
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
      return {
        ...holder,
        instanceId: holder.instanceId ?? target?.instanceId ?? undefined,
        model: holder.model ?? target?.model,
      };
    });
    const holderByTarget = new Map(
      holders.map((holder) => [holder.targetId, holder]),
    );
    const targets = planRequest.targets.map((target) => {
      if (target.id === candidateTargetId) {
        return target;
      }
      const holder = holderByTarget.get(target.id);
      return withHolderPriority(
        holder ? overlayHolderState(target, holder) : target,
        holders,
      );
    });

    const plan = planApiProxyRequest(
      { ...planRequest, targets, requestedTargetId: candidateTargetId },
      { allowBusyEviction: true },
    );

    if (!plan.ok) {
      return { type: "wait" };
    }
    if (plan.preemptTargetIds.length === 0) {
      return { type: "admit" };
    }

    const victims = displacingActions(plan).filter((action) =>
      plan.preemptTargetIds.includes(action.targetId),
    );
    const leaseIds = holders
      .filter((holder) =>
        victims.some(
          (victim) =>
            (holder.running && victim.targetId === holder.targetId) ||
            (runsOnInstance(holder, victim.instanceId) &&
              (victim.type === "stop-instance" ||
                victim.model === holder.model)),
        ),
      )
      .map((holder) => holder.leaseId);
    if (leaseIds.length === 0) {
      return { type: "wait" };
    }
    return { type: "preempt", leaseIds };
  };
}
