import {
  instanceIdFromEndpointId,
  type ApiProxyTargetRecord,
} from "@arriero/core";

import { listInstances } from "../instances/repository.js";
import { residentMemory } from "../process/runtime-endpoint.js";
import { listMemoryPools } from "../resources/repository.js";
import {
  computeDomainCoordinator,
  type DomainLease,
} from "./domain-coordinator.js";
import { apiProxyInflight } from "./inflight.js";
import type { ApiProxyProtocolDiagnostic } from "./protocol.js";
import { getApiProxyTarget, listApiProxyTargets } from "./repository.js";
import { computeDomains } from "./resource-domains.js";
import { apiProxyTargetInstanceName } from "./target-instance.js";

export type ApiProxyRunReservation = {
  runId: string;
  label: string;
  instanceNames: string[];
  expectedEndAt: string | null;
};

export type ApiProxyReservationScope = {
  instanceNames: string[];
  targetNames: string[];
  domains: string[];
  drawsDeclared: boolean;
};

export type ApiProxyReservationHandle = {
  reservation: ApiProxyRunReservation;
  release: () => void;
};

export class ApiProxyReservationError extends Error {}

const POLL_MS = 200;
const DEFAULT_RETRY_AFTER_SECONDS = 60;

type ReservationEntry = {
  reservation: ApiProxyRunReservation;
  lease: DomainLease | null;
  draining: boolean;
};

const reservations = new Map<string, ReservationEntry>();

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

export function pinnedApiProxyInstanceNames(): Set<string> {
  const names = new Set<string>();
  for (const { reservation, draining } of reservations.values()) {
    if (draining) continue;
    for (const name of reservation.instanceNames) {
      names.add(name);
    }
  }
  return names;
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

export function activeInstanceRequests(instanceNames: Set<string>): string[] {
  return [...apiProxyInflight.activeTargetIds()].filter((targetId) => {
    const name = apiProxyTargetInstanceName(
      targetId,
      getApiProxyTarget(targetId),
    );
    return name !== null && instanceNames.has(name);
  });
}

function waitFor<T>(
  probe: () => T | null,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      const value = probe();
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

export async function reserveApiProxyInstances(input: {
  runId: string;
  label: string;
  instanceName: string;
  expectedEndAt: string | null;
  drainTimeoutMs: number;
  signal?: AbortSignal | undefined;
}): Promise<ApiProxyReservationHandle> {
  const scope = apiProxyReservationScope(input.instanceName);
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
  const names = new Set(scope.instanceNames);
  const drained = await waitFor(
    () => (activeInstanceRequests(names).length === 0 ? true : null),
    input.drainTimeoutMs,
    input.signal,
  );
  if (drained === null) {
    const active = activeInstanceRequests(names);
    release();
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
      release();
      throw new ApiProxyReservationError(
        "the resource pools of the instance stayed busy",
      );
    }
    entry.lease = lease;
  }
  entry.draining = false;
  return { reservation, release };
}
