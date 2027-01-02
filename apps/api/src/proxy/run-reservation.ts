import {
  instanceIdFromEndpointId,
  isRouterInstance,
  type Instance,
  type ApiProxyTargetRecord,
} from "@arriero/core";

import { getInstance, listInstances } from "../instances/repository.js";
import { residentMemory } from "../process/runtime-endpoint.js";
import { latestProcessRun } from "../process/runs-repository.js";
import {
  admitInstanceDraw,
  formatAdmissionError,
} from "../resources/ledger.js";
import { listMemoryPools } from "../resources/repository.js";
import {
  computeDomainCoordinator,
  MemoryPlanBlockedError,
} from "./domain-coordinator.js";
import {
  buildApiProxyPlanRequest,
  getApiProxyPlanPreview,
} from "./idle-maintenance.js";
import type { ApiProxyProtocolDiagnostic } from "./protocol.js";
import { listApiProxyTargets } from "./repository.js";
import {
  reservations,
  type ApiProxyRunReservation,
  type ReservationEntry,
} from "./reservation-state.js";
import { routerModelTarget } from "./router-residents.js";
import { blockedPlanReason } from "./scheduler.js";
import { executeApiProxyTargetReadiness } from "./target-lifecycle.js";
import { computeDomains } from "./resource-domains.js";
import {
  activeInstanceRequests,
  apiProxyTargetInstanceName,
} from "./target-instance.js";

export type ApiProxyReservationScope = {
  instanceNames: string[];
  targetNames: string[];
  domains: string[];
  drawsDeclared: boolean;
};

export type ApiProxyReservationHandle = {
  reservation: ApiProxyRunReservation;
  freshProcess: boolean;
  release: () => void;
};

export class ApiProxyReservationError extends Error {}

const POLL_MS = 200;
const BLOCKED_SETTLE_MS = 3000;
const DEFAULT_RETRY_AFTER_SECONDS = 60;

export function apiProxyReservationScope(
  instanceName: string,
): ApiProxyReservationScope {
  const instances = listInstances();
  const pools = listMemoryPools();
  const subject = instances.find((instance) => instance.name === instanceName);
  const domains = subject ? computeDomains(subject.memory, pools) : [];
  const names = new Set([instanceName]);
  if (domains.length > 0) {
    for (const instance of instances) {
      const drawn = computeDomains(residentMemory(instance), pools);
      if (drawn.some((domain) => domains.includes(domain))) {
        names.add(instance.name);
      }
    }
  }
  const instanceNames = [...names].sort();
  return {
    instanceNames,
    targetNames: listApiProxyTargets()
      .filter((target) => {
        const name = instanceIdFromEndpointId(target.endpointId);
        return name !== null && names.has(name);
      })
      .map((target) => target.name)
      .sort(),
    domains,
    drawsDeclared: domains.length > 0,
  };
}

export function apiProxyInstanceReservation(
  instanceName: string | null,
): ApiProxyRunReservation | null {
  if (instanceName === null) {
    return null;
  }
  for (const { reservation } of reservations.values()) {
    if (reservation.instanceNames.includes(instanceName)) {
      return reservation;
    }
  }
  return null;
}

export function apiProxyTargetReservation(
  targetId: string,
  target: Pick<ApiProxyTargetRecord, "endpointId"> | null,
): ApiProxyRunReservation | null {
  return apiProxyInstanceReservation(
    apiProxyTargetInstanceName(targetId, target),
  );
}

export function apiProxyReservationDiagnostic(
  reservation: ApiProxyRunReservation,
  now = Date.now(),
): ApiProxyProtocolDiagnostic {
  const endMs = reservation.expectedEndAt
    ? Date.parse(reservation.expectedEndAt)
    : Number.NaN;
  const retryAfterSeconds = Number.isFinite(endMs)
    ? Math.max(1, Math.ceil((endMs - now) / 1000))
    : DEFAULT_RETRY_AFTER_SECONDS;
  const until = reservation.expectedEndAt
    ? ` until about ${reservation.expectedEndAt}`
    : "";
  return {
    status: 503,
    code: "arriero_proxy_instance_reserved",
    param: "model",
    message: `The instance behind this model is reserved by benchmark run "${reservation.label}"${until}; retry later.`,
    retryAfterSeconds,
  };
}

function waitFor<T>(
  probe: (deadline: number) => T | null,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      const value = probe(deadline);
      if (value !== null) {
        resolve(value);
        return;
      }
      if (signal?.aborted || Date.now() >= deadline) {
        resolve(null);
        return;
      }
      setTimeout(check, POLL_MS);
    };
    check();
  });
}

function createSettledCheck() {
  let since: number | null = null;
  return (blocked: boolean) => {
    since = blocked ? (since ?? Date.now()) : null;
    return since !== null && Date.now() - since >= BLOCKED_SETTLE_MS;
  };
}

async function instancesWithoutLoadedModel(): Promise<string[]> {
  const { request } = await buildApiProxyPlanRequest({ mode: "request" });
  const holding = new Set(
    request.targets
      .filter(
        (target) => target.holdsMemory || target.runtime?.state === "ready",
      )
      .map(({ instanceId }) => instanceId),
  );
  return request.targets.flatMap(({ instanceId }) =>
    instanceId && !holding.has(instanceId) ? instanceId : [],
  );
}

export async function assertReplayCapacity(instance: Instance) {
  const fit = admitInstanceDraw(instance.memory, {
    excludeInstanceIds: [
      instance.name,
      ...(await instancesWithoutLoadedModel()),
    ],
  });
  if (!fit.ok) {
    throw new ApiProxyReservationError(
      `${instance.name}: ${formatAdmissionError(fit)}`,
    );
  }
}

async function restoreReplayTarget(
  instanceName: string,
  model: string | null,
  scope: ApiProxyReservationScope,
  signal: AbortSignal | undefined,
) {
  const instance = getInstance(instanceName);
  if (!instance)
    throw new ApiProxyReservationError("benchmark instance no longer exists");
  const routerModel = isRouterInstance(instance) ? model : null;
  const stopped = !instance.pid;
  if (!stopped && !routerModel) return false;
  if (stopped) {
    const reason = latestProcessRun(instanceName)?.stopReason;
    if (reason !== "eviction" && reason !== "idle") {
      throw new ApiProxyReservationError(
        "benchmark instance stopped during reservation",
      );
    }
  }
  const targets = listApiProxyTargets().filter(
    (target) => instanceIdFromEndpointId(target.endpointId) === instanceName,
  );
  const target =
    targets.find((item) => item.model === routerModel) ??
    (routerModel
      ? routerModelTarget(instanceName, routerModel, targets)
      : targets[0]);
  if (!target) {
    throw new ApiProxyReservationError(
      "missing proxy target for displaced benchmark instance",
    );
  }
  const preview = await getApiProxyPlanPreview({
    mode: "request",
    requestedTargetId: target.id,
    extraTarget: target,
    forExecution: true,
  });
  const blockedForGood = createSettledCheck();
  const result = await executeApiProxyTargetReadiness(
    target,
    preview,
    {
      domains: scope.domains,
      extraTarget: target,
      assertPlan(plan) {
        signal?.throwIfAborted();
        if (blockedForGood(!plan.ok))
          throw new ApiProxyReservationError(blockedPlanReason(plan));
        for (const action of plan.actions) {
          if (
            action.instanceId &&
            !scope.instanceNames.includes(action.instanceId)
          )
            throw new ApiProxyReservationError(
              "benchmark memory pools changed during reservation",
            );
        }
      },
    },
    signal,
  );
  if (!result.ok) throw new ApiProxyReservationError(result.diagnostic.message);
  return (
    result.executed.includes("start-instance") &&
    !result.executed.includes("restore-slot")
  );
}

function refuseStalledRequests(
  reservation: ApiProxyRunReservation,
  domains: string[],
  deadline: number,
) {
  const diagnostic = apiProxyReservationDiagnostic(reservation);
  computeDomainCoordinator.refuseStalledWaiters(
    domains,
    deadline,
    new MemoryPlanBlockedError(diagnostic.message, diagnostic),
  );
}

export async function reserveApiProxyInstances(input: {
  runId: string;
  label: string;
  instanceName: string;
  model?: string | null;
  requireRunning?: boolean;
  expectedEndAt: string | null;
  drainTimeoutMs: number;
  signal?: AbortSignal | undefined;
}): Promise<ApiProxyReservationHandle> {
  const scope = apiProxyReservationScope(input.instanceName);
  const requireRunning =
    input.requireRunning || Boolean(getInstance(input.instanceName)?.pid);
  const taken = scope.instanceNames.filter(
    (name) => apiProxyInstanceReservation(name) !== null,
  );
  if (taken.length > 0) {
    throw new ApiProxyReservationError(
      `instances already reserved by another run: ${taken.join(", ")}`,
    );
  }
  const reservation: ApiProxyRunReservation = {
    runId: input.runId,
    label: input.label,
    instanceNames: scope.instanceNames,
    expectedEndAt: input.expectedEndAt,
  };
  const entry: ReservationEntry = {
    reservation,
    lease: null,
    draining: true,
  };
  reservations.set(input.runId, entry);
  const release = () => {
    if (reservations.get(input.runId) !== entry) return;
    reservations.delete(input.runId);
    entry.lease?.release();
  };
  try {
    const names = new Set(scope.instanceNames);
    const stalledForGood = createSettledCheck();
    const drained = await waitFor(
      (drainDeadline) => {
        if (activeInstanceRequests(names).length === 0) return true;
        if (
          stalledForGood(
            computeDomainCoordinator.hasStalledWaiters(
              scope.domains,
              drainDeadline,
            ),
          )
        ) {
          refuseStalledRequests(reservation, scope.domains, drainDeadline);
        }
        return null;
      },
      input.drainTimeoutMs,
      input.signal,
    );
    if (drained === null) {
      const active = activeInstanceRequests(names);
      throw new ApiProxyReservationError(
        input.signal?.aborted
          ? "the reservation was canceled"
          : `proxy requests still running on the reserved instances: ${active.join(", ")}`,
      );
    }
    if (scope.domains.length > 0) {
      const lease = await waitFor(
        () => computeDomainCoordinator.tryAcquireMaintenance(scope.domains),
        input.drainTimeoutMs,
        input.signal,
      );
      if (lease === null) {
        throw new ApiProxyReservationError(
          "the resource pools of the instance stayed busy",
        );
      }
      entry.lease = lease;
    }
    input.signal?.throwIfAborted();
    const freshProcess = requireRunning
      ? await restoreReplayTarget(
          input.instanceName,
          input.model ?? null,
          scope,
          input.signal,
        )
      : false;
    entry.draining = false;
    return { reservation, freshProcess, release };
  } catch (error) {
    release();
    throw error;
  }
}
