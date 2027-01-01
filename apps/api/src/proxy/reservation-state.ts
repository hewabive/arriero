import type { DomainLease } from "./domain-coordinator.js";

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
