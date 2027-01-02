import {
  instanceEndpointId,
  type ApiProxyTargetRecord,
  type Instance,
  type InstanceHealthSummary,
} from "@arriero/core";

import { modelRecordsFromProbe } from "../instances/endpoint.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { modelRuntimeState } from "./runtime.js";
import { isRouterUpstream } from "./target-availability.js";

const DEFAULT_TARGET_PRIORITY = 100;

function residentTargetId(instanceId: string, model: string): string {
  return `router-model:${canonicalJsonDigest([instanceId, model]).slice(0, 16)}`;
}

function residentModels(health: InstanceHealthSummary): string[] {
  const { models } = health.probe;
  if (!models?.ok) return [];
  return modelRecordsFromProbe(models)
    .filter(({ status }) =>
      ["ready", "loading"].includes(
        modelRuntimeState(status?.toLowerCase() ?? null),
      ),
    )
    .map(({ id }) => id);
}

export function isEmptyRouter(
  instance: Instance,
  health: InstanceHealthSummary,
): boolean {
  return (
    isRouterUpstream(instance, health) &&
    health.probe.models?.ok === true &&
    residentModels(health).length === 0
  );
}

export function mayHoldUnseenModel(
  instance: Instance,
  known: InstanceHealthSummary | undefined,
): boolean {
  return known
    ? isEmptyRouter(instance, known)
    : isRouterUpstream(instance, known);
}

export function routerModelTarget(
  instanceId: string,
  model: string,
  owners: ApiProxyTargetRecord[],
): ApiProxyTargetRecord {
  return {
    id: residentTargetId(instanceId, model),
    name: `${instanceId}/${model}`,
    endpointId: instanceEndpointId(instanceId),
    model,
    role: "interactive",
    priority: owners.length
      ? Math.max(...owners.map(({ priority }) => priority))
      : DEFAULT_TARGET_PRIORITY,
    preemptible: owners.every((owner) => owner.preemptible),
    saveSlotsBeforeUnload: false,
    slotIds: [],
    idleUnloadMs: null,
  };
}

export function unclaimedRouterModelTargets(input: {
  ownersByInstanceId: Map<string, ApiProxyTargetRecord[]>;
  instances: Instance[];
  healthByInstanceId: Map<string, InstanceHealthSummary>;
}): ApiProxyTargetRecord[] {
  return [...input.ownersByInstanceId].flatMap(([instanceId, owners]) => {
    const health = input.healthByInstanceId.get(instanceId);
    const instance = input.instances.find(({ name }) => name === instanceId);
    const claimed = new Set(owners.map(({ model }) => model));
    if (!health || !isRouterUpstream(instance, health) || claimed.has(null)) {
      return [];
    }
    return residentModels(health)
      .filter((model) => !claimed.has(model))
      .map((model) => routerModelTarget(instanceId, model, owners));
  });
}
