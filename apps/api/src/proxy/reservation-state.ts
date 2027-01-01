import type { DomainLease } from "./domain-coordinator.js";
import { apiProxyInflight } from "./inflight.js";
import { getApiProxyTarget } from "./repository.js";
import { apiProxyTargetInstanceName } from "./target-instance.js";

export type ApiProxyRunReservation = {
  runId: string;
  label: string;
  instanceNames: string[];
  expectedEndAt: string | null;
};

export type ReservationEntry = {
  reservation: ApiProxyRunReservation;
  lease: DomainLease | null;
  draining: boolean;
};

export const reservations = new Map<string, ReservationEntry>();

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

export function activeInstanceRequests(instanceNames: Set<string>): string[] {
  return [...apiProxyInflight.activeTargetIds()].filter((targetId) => {
    const name = apiProxyTargetInstanceName(
      targetId,
      getApiProxyTarget(targetId),
    );
    return name !== null && instanceNames.has(name);
  });
}
