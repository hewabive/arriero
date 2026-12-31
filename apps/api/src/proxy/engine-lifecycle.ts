import {
  engineDescriptor,
  type ApiProxySchedulerAction,
  type EngineNativeApiId,
  type Instance,
} from "@arriero/core";

import {
  llamaEndpointErrorMessage,
  probeLlamaSlots,
  requestLlamaModelAction,
  requestLlamaSlotAction,
} from "../llama/probe.js";
import { getInstance } from "../instances/repository.js";
import { runtimeInstanceBaseUrl } from "../process/runtime-endpoint.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { forgetResidencyHealth } from "./instance-health-cache.js";
import {
  addApiProxySavedSlotId,
  apiProxySlotFilename,
  getApiProxyTarget,
  removeApiProxySavedSlotId,
} from "./repository.js";
import { measuredSlots } from "./target-availability.js";
import { apiProxyTargetInstanceName } from "./target-instance.js";

export async function confirmIdleForEviction(
  instance: Instance,
  action: ApiProxySchedulerAction,
): Promise<boolean> {
  const model = action.type === "stop-instance" ? null : action.model;
  if (engineDescriptor(instance.kind).nativeApi === "llama") {
    const baseUrl = runtimeInstanceBaseUrl(instance);
    if (!baseUrl) return false;
    const slots = await probeLlamaSlots(baseUrl, model);
    if (measuredSlots(slots)?.active !== 0) return false;
  }
  const current = getInstance(instance.name);
  if (
    !current ||
    current.pid !== instance.pid ||
    current.status !== instance.status
  ) {
    return false;
  }
  for (const id of computeDomainCoordinator.busyTargetIds()) {
    const target = getApiProxyTarget(id);
    if (
      apiProxyTargetInstanceName(id, target) === instance.name &&
      (!model || !target?.model || target.model === model)
    ) {
      return false;
    }
  }
  return true;
}

type EngineLifecycle = {
  model?: (
    instance: Instance,
    action: "load" | "unload",
    model: string,
  ) => Promise<void>;
  slot?: (
    instance: Instance,
    action: "save" | "restore",
    slotId: number,
    filename: string,
  ) => Promise<void>;
};

const drivers: Record<EngineNativeApiId, EngineLifecycle> = {
  none: {},
  llama: {
    async model(instance, action, model) {
      const result = await requestLlamaModelAction(instance, action, model);
      if (!result.response.ok)
        throw new Error(llamaEndpointErrorMessage(result.response));
    },
    async slot(instance, action, slotId, filename) {
      const result = await requestLlamaSlotAction(instance, action, slotId, {
        filename,
      });
      if (!result.response.ok)
        throw new Error(llamaEndpointErrorMessage(result.response));
    },
  },
};

export async function changeModel(
  instance: Instance,
  action: "load" | "unload",
  model: string,
) {
  const descriptor = engineDescriptor(instance.kind);
  const driver = drivers[descriptor.nativeApi];
  if (!descriptor.proxy.modelLoadUnload || !driver.model)
    throw new Error(descriptor.displayName + " does not support model actions");
  await driver.model(instance, action, model);
  forgetResidencyHealth(instance.name);
}

export async function changeSlot(
  instance: Instance,
  action: "save" | "restore",
  slotId: number,
  targetId: string,
) {
  const descriptor = engineDescriptor(instance.kind);
  const driver = drivers[descriptor.nativeApi];
  if (!descriptor.proxy.slotSave || !driver.slot)
    throw new Error(descriptor.displayName + " does not support slot actions");
  await driver.slot(
    instance,
    action,
    slotId,
    apiProxySlotFilename(targetId, slotId),
  );
  if (action === "save") addApiProxySavedSlotId(targetId, slotId);
  else removeApiProxySavedSlotId(targetId, slotId);
}
