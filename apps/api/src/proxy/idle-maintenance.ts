import {
  type ApiProxyPlanPreview,
  type ApiProxySchedulerAction,
  type ApiProxySchedulerPlanRequest,
  type ApiProxyTargetRecord,
  type ApiProxyTargetRuntime,
  type Instance,
  type InstanceHealthSummary,
} from "@arriero/core";

import { config } from "../config.js";
import { getInstance } from "../instances/repository.js";
import { logger } from "../logger.js";
import { listMemoryPools } from "../resources/repository.js";
import {
  isResidentInstance,
  schedulerPoolInputs,
} from "../resources/ledger.js";
import {
  changeModel,
  changeSlot,
  confirmIdleForEviction,
} from "./engine-lifecycle.js";
import { supervisor } from "../process/supervisor.js";
import { startAsyncIntervalLoop } from "../utils/interval-loop.js";
import { residentMemory } from "../process/runtime-endpoint.js";
import {
  computeDomainCoordinator,
  instanceSlotDomain,
} from "./domain-coordinator.js";
import {
  proxyEngineGates,
  schedulerTargetPreemptible,
} from "./engine-capabilities.js";
import { residencyReadingSuperseded } from "./instance-health-cache.js";
import { apiProxyPendingResume } from "./pending-resume.js";
import { pinnedApiProxyInstanceNames } from "./reservation-state.js";
import { computeDomains } from "./resource-domains.js";
import { isEmptyRouter } from "./router-residents.js";
import { getApiProxyRuntimeSnapshot } from "./runtime-snapshot.js";
import { activeInstanceRequests } from "./target-instance.js";
import {
  fitsWithoutOtherResidents,
  planApiProxyIdleMaintenance,
  planApiProxyRequest,
} from "./scheduler.js";

function reservedTargetIds(
  targets: Array<{ id: string; instanceId: string | null }>,
): string[] {
  const reserved = pinnedApiProxyInstanceNames();
  if (reserved.size === 0) {
    return [];
  }
  return targets
    .filter((target) => target.instanceId && reserved.has(target.instanceId))
    .map((target) => target.id);
}

type PlanInput = {
  mode: "request" | "idle";
  requestedTargetId?: string | undefined;
  preferredTargetId?: string | undefined;
  extraTarget?: ApiProxyTargetRecord | undefined;
  residency?: "cached" | "prompt" | undefined;
  forExecution?: boolean;
};

const SNAPSHOT_READS = 3;

const ENGINE_SETTLE_MS = 500;

async function readSchedulingRuntime(input: PlanInput) {
  for (let read = 1; ; read++) {
    const runtime = await getApiProxyRuntimeSnapshot({
      purpose: "scheduling",
      forExecution: input.forExecution,
      extraTarget: input.extraTarget,
      residency: input.residency,
      requestedTargetId:
        input.mode === "request" ? input.requestedTargetId : undefined,
    });
    const instances = new Map(
      [...runtime.readings.keys()].map((id) => [id, getInstance(id)]),
    );
    const superseded = [...runtime.readings].some(([id, reading]) => {
      const instance = instances.get(id);
      return instance && residencyReadingSuperseded(instance, reading);
    });
    if (!superseded || read === SNAPSHOT_READS) return { runtime, instances };
  }
}

function instancesUsedByProxy(
  readings: Awaited<ReturnType<typeof getApiProxyRuntimeSnapshot>>["readings"],
): Set<string> {
  const used = computeDomainCoordinator.busyInstanceIds();
  for (const [id, { startedAt }] of readings) {
    if (
      computeDomainCoordinator.releasedAt(id) >=
      startedAt - ENGINE_SETTLE_MS
    ) {
      used.add(id);
    }
  }
  return used;
}

function holdsMemoryWhileUnready(
  instance: Instance,
  health: InstanceHealthSummary | undefined,
  state: ApiProxyTargetRuntime["state"],
): boolean {
  if (instance.status === "stopping") return true;
  return (
    state !== "ready" &&
    state !== "unloaded" &&
    isResidentInstance(instance) &&
    !(health && isEmptyRouter(instance, health))
  );
}

export async function buildApiProxyPlanRequest(input: PlanInput): Promise<{
  request: ApiProxySchedulerPlanRequest;
  runtime: Awaited<ReturnType<typeof getApiProxyRuntimeSnapshot>>;
  evictableWhenIdle: Set<string>;
}> {
  const { runtime, instances } = await readSchedulingRuntime(input);
  const usedInstances = instancesUsedByProxy(runtime.readings);
  const runtimeByTargetId = new Map(
    runtime.snapshot.targets.map((target) => [target.targetId, target]),
  );
  const evictableWhenIdle = new Set<string>();
  const targets = runtime.targets.map((target) => {
    const observed = runtimeByTargetId.get(target.id);
    const instanceId = observed?.instanceId ?? null;
    const instance = instanceId ? (instances.get(instanceId) ?? null) : null;
    const targetRuntime =
      observed && instance?.status === "stopping"
        ? { ...observed, state: "loading" as const }
        : observed;
    const draws = instance ? residentMemory(instance) : [];
    const capabilities = proxyEngineGates(instance);
    if (
      instanceId &&
      usedInstances.has(instanceId) &&
      schedulerTargetPreemptible(instance, target.preemptible, 0)
    ) {
      evictableWhenIdle.add(target.id);
    }
    const preemptible = schedulerTargetPreemptible(
      instance,
      target.preemptible,
      targetRuntime?.activeRequests ?? 0,
    );
    return targetRuntime
      ? {
          ...target,
          preemptible,
          instanceId,
          runtime: targetRuntime,
          draws,
          holdsMemory: Boolean(
            instance &&
            holdsMemoryWhileUnready(
              instance,
              runtime.readings.get(instance.name)?.health,
              targetRuntime.state,
            ),
          ),
          capabilities,
        }
      : {
          ...target,
          preemptible,
          instanceId: null,
          draws,
          holdsMemory: false,
          capabilities,
        };
  });
  const targetInstanceIds = new Set(
    runtime.snapshot.targets.flatMap(({ instanceId }) => instanceId ?? []),
  );
  const request: ApiProxySchedulerPlanRequest = {
    mode: input.mode,
    now: runtime.snapshot.checkedAt,
    targets,
    pools: schedulerPoolInputs(targetInstanceIds),
    protectedTargetIds: [...computeDomainCoordinator.wantedTargetIds()],
    pinnedTargetIds: [
      ...apiProxyPendingResume.targetIds(),
      ...reservedTargetIds(targets),
    ],
  };
  if (input.requestedTargetId) {
    request.requestedTargetId = input.requestedTargetId;
  }
  if (input.preferredTargetId) {
    request.preferredTargetId = input.preferredTargetId;
  }
  return { request, runtime, evictableWhenIdle };
}

function isEvictionAction(action: ApiProxySchedulerAction) {
  return (
    action.type === "save-slot" ||
    action.type === "unload-model" ||
    action.type === "stop-instance"
  );
}

async function planForExecution(request: ApiProxySchedulerPlanRequest) {
  let plan = planApiProxyRequest(request);
  while (plan.ok) {
    const action = plan.actions[0];
    if (
      !action?.instanceId ||
      action.targetId === request.requestedTargetId ||
      !isEvictionAction(action)
    ) {
      break;
    }
    const instance = getInstance(action.instanceId);
    if (instance && (await confirmIdleForEviction(instance, action))) {
      break;
    }
    (request.pinnedTargetIds ??= []).push(action.targetId);
    plan = planApiProxyRequest(request);
  }
  return plan;
}

export async function buildApiProxyPlanContext(input: PlanInput): Promise<{
  request: ApiProxySchedulerPlanRequest;
  preview: ApiProxyPlanPreview;
  evictableWhenIdle: Set<string>;
  canWaitForMemory: boolean;
  extraTarget: ApiProxyTargetRecord | undefined;
}> {
  const { request, runtime, evictableWhenIdle } =
    await buildApiProxyPlanRequest(input);
  const plan =
    input.mode === "idle"
      ? planApiProxyIdleMaintenance(request)
      : input.forExecution
        ? await planForExecution(request)
        : planApiProxyRequest(request);

  const preview: ApiProxyPlanPreview = {
    checkedAt: runtime.snapshot.checkedAt,
    runtime: runtime.snapshot,
    plan,
  };
  const canWaitForMemory =
    input.mode === "request" && !plan.ok && fitsWithoutOtherResidents(request);
  return {
    request,
    evictableWhenIdle,
    preview,
    canWaitForMemory,
    extraTarget: input.extraTarget,
  };
}

export async function getApiProxyPlanPreview(input: PlanInput) {
  return (await buildApiProxyPlanContext(input)).preview;
}

function logExecutedIdleAction(action: ApiProxySchedulerAction) {
  logger.info(
    {
      action: action.type,
      targetId: action.targetId,
      instanceId: action.instanceId,
      model: action.model,
      slotId: action.slotId,
      reason: action.reason,
    },
    "api proxy idle maintenance executed action",
  );
}

function interruptsActiveRequest(
  action: ApiProxySchedulerAction,
  instanceName: string,
): boolean {
  const active = activeInstanceRequests(new Set([instanceName]));
  return action.type === "stop-instance"
    ? active.length > 0
    : active.includes(action.targetId);
}

async function runApiProxyIdleMaintenancePass(draining: boolean) {
  apiProxyPendingResume.sweep();
  const preview = await getApiProxyPlanPreview({ mode: "idle" });
  const actionsByTarget = new Map<
    string,
    (typeof preview.plan.actions)[number][]
  >();
  for (const action of preview.plan.actions) {
    if (!isEvictionAction(action)) {
      continue;
    }
    const bucket = actionsByTarget.get(action.targetId);
    if (bucket) {
      bucket.push(action);
    } else {
      actionsByTarget.set(action.targetId, [action]);
    }
  }
  if (actionsByTarget.size === 0) {
    return;
  }

  const pools = listMemoryPools();
  for (const [, actions] of actionsByTarget) {
    const instanceId = actions[0]?.instanceId ?? null;
    const instance = instanceId ? getInstance(instanceId) : null;
    if (!instance) {
      continue;
    }
    const domains = computeDomains(residentMemory(instance), pools);
    if (draining && !computeDomainCoordinator.hasMemoryWaiters(domains))
      continue;
    const lease = computeDomainCoordinator.tryAcquireMaintenance(
      [...domains, instanceSlotDomain(instance.name)],
      { ignoreWaiters: true },
    );
    if (!lease) {
      continue;
    }
    try {
      for (const action of actions) {
        if (
          !(await confirmIdleForEviction(instance, action)) ||
          interruptsActiveRequest(action, instance.name)
        ) {
          break;
        }
        if (action.type === "save-slot" && action.slotId !== null) {
          await changeSlot(instance, "save", action.slotId, action.targetId);
          logExecutedIdleAction(action);
        } else if (action.type === "unload-model" && action.model) {
          await changeModel(instance, "unload", action.model);
          logExecutedIdleAction(action);
        } else if (action.type === "stop-instance") {
          supervisor.stop(instance.name, "idle");
          logExecutedIdleAction(action);
          if (!(await supervisor.waitForExit(instance.name))) {
            logger.warn(
              { instanceId: instance.name },
              "instance is still running after an idle stop",
            );
          }
        }
      }
    } finally {
      lease.release();
    }
  }
}

export function startApiProxyIdleMaintenanceLoop(options?: {
  intervalMs?: number | undefined;
  onError?: ((error: unknown) => void) | undefined;
}): () => void {
  return startAsyncIntervalLoop(runApiProxyIdleMaintenancePass, {
    intervalMs: options?.intervalMs ?? config.proxy.idleMaintenanceIntervalMs,
    duringDrain: () => computeDomainCoordinator.hasMemoryWaiters(),
    onError: options?.onError,
  });
}
