import {
  engineDescriptor,
  type EngineNativeApiId,
  type Instance,
} from "@arriero/core";

import {
  llamaEndpointErrorMessage,
  requestLlamaModelAction,
  requestLlamaSlotAction,
} from "../llama/probe.js";
import { forgetResidencyHealth } from "./instance-health-cache.js";
import {
  addApiProxySavedSlotId,
  apiProxySlotFilename,
  removeApiProxySavedSlotId,
} from "./repository.js";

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
