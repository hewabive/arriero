import type { ApiProxyPlanPreview, ApiProxyTargetRecord } from "@arriero/core";

import { getInstance } from "../instances/repository.js";
import { getInstanceHealthSummary } from "../process/health-summary.js";
import { configuredPolicy } from "../process/runtime-endpoint.js";
import { changeModel, changeSlot } from "./engine-lifecycle.js";
import {
  ProcessActionHttpError,
  actionErrorProxyMessage,
  startOrRecoverManagedInstance,
  stopManagedInstance,
} from "../process/managed-lifecycle.js";
import {
  domainSwapCoordinator,
  SwapTurnAbortedError,
} from "./domain-swap-coordinator.js";
import { getApiProxyPlanPreview } from "./idle-maintenance.js";
import {
  canceledReadiness,
  executeApiProxyPublicMvpPlan,
  type ApiProxyPublicExecutorResult,
} from "./public-executor.js";
import { removeApiProxySavedSlotId } from "./repository.js";

function executionPreview(
  targetId: string,
  extraTarget?: ApiProxyTargetRecord,
) {
  return getApiProxyPlanPreview({
    mode: "request",
    forExecution: true,
    requestedTargetId: targetId,
    extraTarget,
  });
}

function requiresSwap(preview: ApiProxyPlanPreview): boolean {
  return (
    preview.plan.ok &&
    preview.plan.actions.some((action) => action.type !== "route-request")
  );
}

export async function executeApiProxyTargetReadiness(
  target: ApiProxyTargetRecord,
  initialPreview: ApiProxyPlanPreview,
  admission: {
    domains: string[];
    updatePlan?: (plan: ApiProxyPlanPreview["plan"]) => void;
    assertPlan?: (plan: ApiProxyPlanPreview["plan"]) => void;
  },
  extraTarget?: ApiProxyTargetRecord | undefined,
  signal?: AbortSignal | undefined,
): Promise<ApiProxyPublicExecutorResult> {
  const { domains, updatePlan, assertPlan } = admission;
  const runWith = (preview: typeof initialPreview) => {
    updatePlan?.(preview.plan);
    return runReadinessExecutor(
      target,
      preview,
      async (targetId) => {
        const next = await executionPreview(targetId, extraTarget);
        updatePlan?.(next.plan);
        return next;
      },
      assertPlan,
      signal,
    );
  };

  if (
    !requiresSwap(initialPreview) ||
    (domains.length === 0 &&
      initialPreview.plan.actions.every(
        (action) => action.targetId === target.id,
      ))
  ) {
    return runWith(initialPreview);
  }

  const swap = async () => {
    const fresh = await executionPreview(target.id, extraTarget);
    return runWith(fresh);
  };
  try {
    return await domainSwapCoordinator.run(domains, swap, signal);
  } catch (error) {
    if (error instanceof SwapTurnAbortedError) {
      return canceledReadiness(target, initialPreview);
    }
    throw error;
  }
}

function runReadinessExecutor(
  target: ApiProxyTargetRecord,
  initialPreview: ApiProxyPlanPreview,
  getPlanPreview: (targetId: string) => Promise<ApiProxyPlanPreview>,
  assertPlan?: (plan: ApiProxyPlanPreview["plan"]) => void,
  signal?: AbortSignal | undefined,
): Promise<ApiProxyPublicExecutorResult> {
  return executeApiProxyPublicMvpPlan({
    target,
    initialPreview,
    ...(signal !== undefined ? { signal } : {}),
    getInstance,
    startupTimeoutMs: (instance) => {
      const policy = configuredPolicy(instance);
      return policy ? policy.health.startupTimeoutSeconds * 1000 : undefined;
    },
    startInstance: async (instance) => {
      try {
        return await startOrRecoverManagedInstance(instance);
      } catch (error) {
        throw new Error(actionErrorProxyMessage(error));
      }
    },
    describeStartFailure: async (instance) =>
      (await getInstanceHealthSummary(instance)).reason,
    loadModel: (instance, model) => changeModel(instance, "load", model),
    unloadModel: (instance, model) => changeModel(instance, "unload", model),
    stopInstance: async (instance) => {
      try {
        await stopManagedInstance(instance.name, {
          reason: "eviction",
          waitForExit: true,
        });
      } catch (error) {
        if (error instanceof ProcessActionHttpError && error.status === 404) {
          return;
        }
        throw new Error(actionErrorProxyMessage(error));
      }
    },
    saveSlot: (instance, slotId, targetId) =>
      changeSlot(instance, "save", slotId, targetId),
    restoreSlot: (instance, slotId, targetId) =>
      changeSlot(instance, "restore", slotId, targetId),
    onRestoreSlotFailed: (targetId, slotId) => {
      removeApiProxySavedSlotId(targetId, slotId);
    },
    getPlanPreview,
    assertPlan,
  });
}
