import type { ApiProxyTargetRecord } from "@arriero/core";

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
import { domainSwapCoordinator } from "./domain-swap-coordinator.js";
import { getApiProxyPlanPreview } from "./idle-maintenance.js";
import {
  executeApiProxyPublicMvpPlan,
  type ApiProxyPublicExecutorResult,
} from "./public-executor.js";
import { removeApiProxySavedSlotId } from "./repository.js";

const EVICTION_EXIT_TIMEOUT_MS = 12_500;

function requiresSwap(
  preview: Awaited<ReturnType<typeof getApiProxyPlanPreview>>,
): boolean {
  return (
    preview.plan.ok &&
    preview.plan.actions.some((action) => action.type !== "route-request")
  );
}

export function executeApiProxyTargetReadiness(
  target: ApiProxyTargetRecord,
  initialPreview: Awaited<ReturnType<typeof getApiProxyPlanPreview>>,
  domains: string[],
  extraTarget?: ApiProxyTargetRecord | undefined,
  signal?: AbortSignal | undefined,
): Promise<ApiProxyPublicExecutorResult> {
  const runWith = (preview: typeof initialPreview) =>
    runReadinessExecutor(target, preview, extraTarget, signal);

  if (domains.length === 0 || !requiresSwap(initialPreview)) {
    return runWith(initialPreview);
  }

  return domainSwapCoordinator.run(domains, async () => {
    const fresh = await getApiProxyPlanPreview({
      mode: "request",
      requestedTargetId: target.id,
      ...(extraTarget !== undefined ? { extraTarget } : {}),
    });
    return runWith(fresh);
  });
}

function runReadinessExecutor(
  target: ApiProxyTargetRecord,
  initialPreview: Awaited<ReturnType<typeof getApiProxyPlanPreview>>,
  extraTarget?: ApiProxyTargetRecord | undefined,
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
          waitForExitMs: EVICTION_EXIT_TIMEOUT_MS,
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
    getPlanPreview: (targetId) =>
      getApiProxyPlanPreview({
        mode: "request",
        requestedTargetId: targetId,
        ...(extraTarget !== undefined ? { extraTarget } : {}),
      }),
  });
}
