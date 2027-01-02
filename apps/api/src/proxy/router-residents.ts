import {
  instanceEndpointId,
  type ApiEndpointRecord,
  type ApiProxyTargetRecord,
  type Instance,
  type InstanceHealthSummary,
} from "@arriero/core";
import { createHash } from "node:crypto";

import { modelRecordsFromProbe } from "../instances/endpoint.js";
import { modelRuntimeState } from "./runtime.js";
import { isRouterUpstream } from "./target-availability.js";
import { resolveApiProxyTarget } from "./targets.js";

function residentTargetId(instanceId: string, model: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([instanceId, model]))
    .digest("hex");
  return `router-model:${digest.slice(0, 16)}`;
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

export function mayHoldUnseenModel(
  instance: Instance,
  known: InstanceHealthSummary | undefined,
): boolean {
  if (!isRouterUpstream(instance, known)) return false;
  return (
    !known || (known.probe.models?.ok === true && !residentModels(known).length)
  );
}

export function unclaimedRouterModelTargets(input: {
  targets: ApiProxyTargetRecord[];
  instances: Instance[];
  endpoints: ApiEndpointRecord[];
  healthByInstanceId: Map<string, InstanceHealthSummary>;
}): ApiProxyTargetRecord[] {
  const ownersByInstanceId = new Map<string, ApiProxyTargetRecord[]>();
  for (const target of input.targets) {
    const { instanceId } = resolveApiProxyTarget(
      target,
      input.instances,
      input.endpoints,
    );
    if (!instanceId) continue;
    const owners = ownersByInstanceId.get(instanceId);
    if (owners) owners.push(target);
    else ownersByInstanceId.set(instanceId, [target]);
  }

  return [...ownersByInstanceId].flatMap(([instanceId, owners]) => {
    const health = input.healthByInstanceId.get(instanceId);
    const instance = input.instances.find(({ name }) => name === instanceId);
    const claimed = new Set(owners.map(({ model }) => model));
    if (!health || !isRouterUpstream(instance, health) || claimed.has(null)) {
      return [];
    }
    const priority = Math.max(...owners.map((owner) => owner.priority));
    const preemptible = owners.every((owner) => owner.preemptible);
    return residentModels(health)
      .filter((model) => !claimed.has(model))
      .map((model) => ({
        id: residentTargetId(instanceId, model),
        name: `${instanceId}/${model}`,
        endpointId: instanceEndpointId(instanceId),
        model,
        role: "interactive" as const,
        priority,
        preemptible,
        saveSlotsBeforeUnload: false,
        slotIds: [],
        idleUnloadMs: null,
      }));
  });
}
