import {
  buildResourceLedger,
  checkDrawAdmission,
  type ApiProxySchedulerPoolInput,
  type Instance,
  type InstanceMemoryDraw,
  type MemoryPool,
  type ResourceAdmission,
  type ResourceLedger,
} from "@arriero/core";

import { residentMemory } from "../process/runtime-endpoint.js";
import { listInstances } from "../instances/repository.js";
import { formatGib } from "../utils/format.js";
import { listMemoryPools } from "./repository.js";

const RESIDENT_STATUSES = new Set<string>(["starting", "running", "stopping"]);

export function isResidentInstance(instance: Instance): boolean {
  return RESIDENT_STATUSES.has(instance.status);
}

type ResidentDraw = { instanceId: string; draws: InstanceMemoryDraw[] };

function currentResidentDraws(
  options: { excludeInstanceIds?: string[] } = {},
): ResidentDraw[] {
  return listInstances()
    .filter(isResidentInstance)
    .filter((instance) => !options.excludeInstanceIds?.includes(instance.name))
    .map((instance) => ({
      instanceId: instance.name,
      draws: residentMemory(instance),
    }));
}

export function currentResourceLedger(
  options: { excludeInstanceIds?: string[] } = {},
): ResourceLedger {
  return buildResourceLedger(listMemoryPools(), currentResidentDraws(options));
}

export function admitInstanceDraw(
  draws: InstanceMemoryDraw[],
  options: { excludeInstanceIds?: string[] } = {},
): ResourceAdmission {
  return checkDrawAdmission(currentResourceLedger(options), draws);
}

export function formatAdmissionError(admission: ResourceAdmission): string {
  const parts = admission.shortfalls.map(
    (shortfall) =>
      `${shortfall.poolId} needs ${formatGib(shortfall.deficitBytes)} more (${formatGib(shortfall.availableBytes)} free)`,
  );
  return `Not enough memory to start: ${parts.join("; ")}`;
}

export function computeSchedulerPoolInputs(
  pools: MemoryPool[],
  residents: ResidentDraw[],
  targetInstanceIds: Set<string>,
): ApiProxySchedulerPoolInput[] {
  return pools.map((pool) => {
    const usedByOthersBytes = residents
      .filter((resident) => !targetInstanceIds.has(resident.instanceId))
      .reduce(
        (sum, resident) =>
          sum +
          resident.draws
            .filter((draw) => draw.poolId === pool.id)
            .reduce((acc, draw) => acc + draw.bytes, 0),
        0,
      );
    return {
      poolId: pool.id,
      kind: pool.kind,
      budgetBytes: Math.max(0, pool.capacityBytes - pool.reservedBytes),
      usedByOthersBytes,
    };
  });
}

export function schedulerPoolInputs(
  targetInstanceIds: Set<string>,
): ApiProxySchedulerPoolInput[] {
  return computeSchedulerPoolInputs(
    listMemoryPools(),
    currentResidentDraws(),
    targetInstanceIds,
  );
}
