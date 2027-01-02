import { performance } from "node:perf_hooks";

import { observeBodyCompletion } from "./body-completion.js";
import type { ApiProxyProtocolDiagnostic } from "./protocol.js";
import { newId } from "../utils/id.js";

export type DomainHolderView = {
  leaseId: string;
  targetId: string;
  instanceId?: string | undefined;
  model?: string | null | undefined;
  priority: number;
  preemptible: boolean;
  running: boolean;
};

export type DomainAdmissionContext = {
  domains: string[];
  holders: DomainHolderView[];
};

export type DomainAdmissionDecision =
  | { type: "admit" }
  | { type: "preempt"; leaseIds: string[] }
  | { type: "wait" };

export type MemoryWatcher = {
  refresh: (discardPendingRead: boolean) => void;
  stop: () => void;
};

export type DomainLeaseMemory = {
  instanceId: string;
  model?: string | null | undefined;
  residency: "resident" | "cold" | "stale";
  displacedInstances: ReadonlySet<string>;
  canDrainBy: (deadline: number) => boolean;
  watch: () => MemoryWatcher;
};

export type DomainLeaseRequest = {
  domains: string[];
  targetId: string;
  requestId?: string | undefined;
  memory?: DomainLeaseMemory | undefined;
  priority: number;
  preemptible: boolean;
  slots?: { instance: string; limit: number } | undefined;
  continuation?: boolean | undefined;
  decide: (context: DomainAdmissionContext) => DomainAdmissionDecision;
  signal?: AbortSignal | undefined;
};

export type DomainLease = {
  id: string;
  targetId: string;
  priority: number;
  domains: string[];
  readonly preemptSignal: AbortSignal;
  yield(): Promise<void>;
  keepDuring<T>(work: () => Promise<T>): Promise<T>;
  release(): void;
};

export class ResourceLeaseAbortedError extends Error {
  constructor(readonly leaseId: string) {
    super(`resource lease ${leaseId} was aborted before admission`);
    this.name = "ResourceLeaseAbortedError";
  }
}

export class MemoryPlanBlockedError extends Error {
  constructor(
    message: string,
    readonly diagnostic?: ApiProxyProtocolDiagnostic,
  ) {
    super(message);
  }
}

export function instanceSlotDomain(instance: string) {
  return "slots/" + instance;
}

const MAINTENANCE_TARGET = "__maintenance__";

const SWAP_FAIRNESS_MS = 2000;

const CONTINUATION_FAIRNESS_MS = 10_000;

type DomainLeaseStatus = "waiting" | "holding" | "suspended" | "settled";

type InternalDomainLease = {
  id: string;
  targetId: string;
  requestId: DomainLeaseRequest["requestId"];
  memory: DomainLeaseRequest["memory"];
  watcher: MemoryWatcher | undefined;
  priority: number;
  preemptible: boolean;
  slots: DomainLeaseRequest["slots"];
  continuation: boolean;
  domains: string[];
  decide: (context: DomainAdmissionContext) => DomainAdmissionDecision;
  seq: number;
  enqueuedAt: number;
  status: DomainLeaseStatus;
  preemptController: AbortController;
  preemptFired: boolean;
  kept: boolean;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  admit: (() => void) | null;
  fail: ((error: Error) => void) | null;
  lease: DomainLease;
};

function domainsOverlap(left: string[], right: string[]): boolean {
  return left.some((domain) => right.includes(domain));
}

function residencyOutdated(
  candidate: InternalDomainLease,
  memory: DomainLeaseMemory,
  overlapping: InternalDomainLease[],
): boolean {
  const outranked =
    candidate.status === "suspended" &&
    overlapping.some((holder) => holder.priority > candidate.priority);
  const displaced =
    memory.residency === "resident" &&
    overlapping.some((holder) =>
      holder.memory?.displacedInstances.has(memory.instanceId),
    );
  return outranked || displaced;
}

type WaiterPreference = {
  prefers: (lease: InternalDomainLease) => boolean;
  fairnessMs: number;
};

function preferenceScores(
  pending: InternalDomainLease[],
  preferences: WaiterPreference[],
  now: number,
): Map<InternalDomainLease, number> {
  const scores = new Map(pending.map((lease) => [lease, 0]));
  for (const preference of preferences) {
    const starved = pending.filter(
      (lease) =>
        !preference.prefers(lease) &&
        now - lease.enqueuedAt >= preference.fairnessMs,
    );
    for (const lease of pending) {
      const applies =
        preference.prefers(lease) &&
        !starved.some((other) => domainsOverlap(other.domains, lease.domains));
      scores.set(lease, (scores.get(lease) ?? 0) * 2 + Number(applies));
    }
  }
  return scores;
}

export class ComputeDomainCoordinator {
  private holders: InternalDomainLease[] = [];
  private waiters: InternalDomainLease[] = [];
  private readonly releases = new Map<string, number>();
  private seq = 0;

  constructor(
    private readonly swapFairnessMs: number = SWAP_FAIRNESS_MS,
    private readonly continuationFairnessMs: number = CONTINUATION_FAIRNESS_MS,
  ) {}

  acquire(request: DomainLeaseRequest): Promise<DomainLease> {
    const internal = this.createLease(request);
    this.waiters.push(internal);

    const promise = new Promise<DomainLease>((resolve, reject) => {
      internal.admit = () => resolve(internal.lease);
      internal.fail = (error) => reject(error);
    });

    this.wireAbort(internal);
    this.scheduleAdmission();
    if (internal.status === "waiting")
      internal.watcher = internal.memory?.watch();
    return promise;
  }

  busyTargetIds(): Set<string> {
    const ids = new Set<string>();
    for (const holder of this.holders) {
      if (
        holder.status === "holding" &&
        holder.targetId !== MAINTENANCE_TARGET
      ) {
        ids.add(holder.targetId);
      }
    }
    return ids;
  }

  busyInstanceIds(): Set<string> {
    const ids = new Set<string>();
    for (const holder of this.holders) {
      if (holder.memory) ids.add(holder.memory.instanceId);
    }
    return ids;
  }

  releasedAt(instanceId: string): number {
    return this.releases.get(instanceId) ?? -Infinity;
  }

  wantedTargetIds(): Set<string> {
    const ids = new Set<string>();
    for (const lease of [...this.holders, ...this.waiters]) {
      if (lease.targetId !== MAINTENANCE_TARGET) {
        ids.add(lease.targetId);
      }
    }
    return ids;
  }

  waitingRequestIds(): Set<string> {
    return new Set(this.waiters.flatMap((lease) => lease.requestId ?? []));
  }

  hasMemoryWaiters(domains?: string[]): boolean {
    return this.waiters.some(
      (lease) =>
        lease.memory && (!domains || domainsOverlap(lease.domains, domains)),
    );
  }

  hasStalledWaiters(domains: string[], deadline: number): boolean {
    return this.stalledWaiters(domains, deadline).length > 0;
  }

  refuseStalledWaiters(
    domains: string[],
    deadline: number,
    error: MemoryPlanBlockedError,
  ) {
    for (const waiter of this.stalledWaiters(domains, deadline)) {
      this.failWaiter(waiter, error);
    }
  }

  private stalledWaiters(
    domains: string[],
    deadline: number,
  ): InternalDomainLease[] {
    return this.waiters.filter(
      (waiter) =>
        waiter.memory &&
        domainsOverlap(waiter.domains, domains) &&
        this.holdersOnDomains(waiter.domains).length === 0 &&
        !waiter.memory.canDrainBy(deadline),
    );
  }

  tryAcquireMaintenance(
    domains: string[],
    options?: { ignoreWaiters: boolean },
  ): DomainLease | null {
    const leases = options?.ignoreWaiters
      ? this.holders
      : [...this.holders, ...this.waiters];
    const occupied = leases.some((lease) =>
      domainsOverlap(lease.domains, domains),
    );
    if (occupied) {
      return null;
    }
    const internal = this.createLease({
      domains,
      targetId: MAINTENANCE_TARGET,
      priority: 0,
      preemptible: false,
      decide: () => ({ type: "wait" }),
    });
    internal.status = "holding";
    this.holders.push(internal);
    return internal.lease;
  }

  private createLease(request: DomainLeaseRequest): InternalDomainLease {
    const internal: InternalDomainLease = {
      id: newId(),
      targetId: request.targetId,
      requestId: request.requestId,
      memory: request.memory,
      watcher: undefined,
      priority: request.priority,
      preemptible: request.preemptible,
      continuation: request.continuation ?? false,
      slots: request.slots,
      domains: request.slots
        ? [...request.domains, instanceSlotDomain(request.slots.instance)]
        : [...request.domains],
      decide: request.decide,
      seq: this.seq++,
      enqueuedAt: Date.now(),
      status: "waiting",
      preemptController: new AbortController(),
      preemptFired: false,
      kept: false,
      signal: request.signal,
      onAbort: undefined,
      admit: null,
      fail: null,
      lease: undefined as unknown as DomainLease,
    };
    internal.lease = this.makeLease(internal);
    return internal;
  }

  private makeLease(internal: InternalDomainLease): DomainLease {
    return {
      id: internal.id,
      targetId: internal.targetId,
      priority: internal.priority,
      domains: internal.domains,
      get preemptSignal() {
        return internal.preemptController.signal;
      },
      yield: () => this.yieldLease(internal),
      keepDuring: (work) => this.keepDuring(internal, work),
      release: () => this.releaseLease(internal),
    };
  }

  private async keepDuring<T>(
    internal: InternalDomainLease,
    work: () => Promise<T>,
  ): Promise<T> {
    internal.kept = true;
    try {
      return await work();
    } finally {
      internal.kept = false;
      if (internal.signal?.aborted) this.abortLease(internal);
    }
  }

  private holdersOnDomains(domains: string[]): InternalDomainLease[] {
    return this.holders.filter((holder) =>
      domainsOverlap(holder.domains, domains),
    );
  }

  scheduleAdmission() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const now = Date.now();
      const isAffine = (lease: InternalDomainLease) =>
        this.holders.some(
          (holder) =>
            holder.status === "holding" &&
            holder.targetId !== MAINTENANCE_TARGET &&
            holder.targetId === lease.targetId &&
            domainsOverlap(holder.domains, lease.domains),
        );
      const pending = this.waiters.filter(
        (lease) => lease.status === "waiting" || lease.status === "suspended",
      );
      const scores = preferenceScores(
        pending,
        [
          { prefers: isAffine, fairnessMs: this.swapFairnessMs },
          {
            prefers: (lease) => lease.continuation,
            fairnessMs: this.continuationFairnessMs,
          },
        ],
        now,
      );
      const candidates = pending.sort(
        (left, right) =>
          right.priority - left.priority ||
          (scores.get(right) ?? 0) - (scores.get(left) ?? 0) ||
          left.seq - right.seq,
      );

      const draining = new Set<string>();
      const claims = new Map<string, number>();
      const rechecking: InternalDomainLease[] = [];
      const outranked = ({ memory, priority, domains }: InternalDomainLease) =>
        (memory && (claims.get(memory.instanceId) ?? priority) > priority) ||
        rechecking.some(
          (lease) =>
            lease.priority > priority && domainsOverlap(lease.domains, domains),
        );
      const suspended = pending.filter((lease) => lease.status === "suspended");
      for (const candidate of candidates) {
        const overlapping = this.holdersOnDomains(candidate.domains);
        const memory = candidate.memory;
        if (memory && draining.has(memory.instanceId)) continue;
        if (outranked(candidate)) continue;
        if (memory && residencyOutdated(candidate, memory, overlapping))
          memory.residency = "stale";
        if (
          overlapping.some((holder) => holder.targetId === MAINTENANCE_TARGET)
        ) {
          continue;
        }

        const slots = candidate.slots;
        if (
          slots &&
          overlapping.filter((h) => h.slots?.instance === slots.instance)
            .length >= slots.limit
        )
          continue;

        const yielded = suspended.filter(
          (lease) =>
            lease !== candidate &&
            domainsOverlap(lease.domains, candidate.domains),
        );
        const decision: DomainAdmissionDecision =
          memory?.residency === "stale"
            ? { type: "wait" }
            : candidate.decide({
                domains: candidate.domains,
                holders: [...yielded, ...overlapping].map((holder) => ({
                  leaseId: holder.id,
                  targetId: holder.targetId,
                  instanceId: holder.memory?.instanceId,
                  model: holder.memory?.model,
                  priority: holder.priority,
                  preemptible: holder.preemptible,
                  running: holder.status === "holding",
                })),
              });

        if (decision.type === "admit") {
          this.promote(candidate);
          progressed = true;
          break;
        }
        if (decision.type === "preempt") {
          this.firePreemptions(overlapping, decision.leaseIds);
        }
        if (!memory) continue;
        const starved = now - candidate.enqueuedAt >= this.swapFairnessMs;
        for (const id of memory.displacedInstances) {
          if (starved) draining.add(id);
          if (!claims.has(id)) claims.set(id, candidate.priority);
        }
        if (
          memory.residency === "stale" &&
          !overlapping.some((holder) => holder.priority > candidate.priority)
        ) {
          rechecking.push(candidate);
        }
      }
    }
  }

  private firePreemptions(
    overlapping: InternalDomainLease[],
    leaseIds: string[],
  ) {
    const requested = new Set(leaseIds);
    for (const holder of overlapping) {
      if (
        requested.has(holder.id) &&
        holder.status === "holding" &&
        holder.preemptible &&
        holder.targetId !== MAINTENANCE_TARGET &&
        !holder.preemptFired &&
        !holder.preemptController.signal.aborted
      ) {
        holder.preemptFired = true;
        holder.preemptController.abort();
      }
    }
  }

  private stopWatching(internal: InternalDomainLease) {
    internal.watcher?.stop();
    internal.watcher = undefined;
  }

  private recordRelease({ memory }: InternalDomainLease) {
    if (memory) this.releases.set(memory.instanceId, performance.now());
  }

  private refreshWaiters({ memory, domains, targetId }: InternalDomainLease) {
    if (memory && this.busyInstanceIds().has(memory.instanceId)) return;
    const maintenance = targetId === MAINTENANCE_TARGET;
    const residencyMayHaveChanged = maintenance || memory?.residency === "cold";
    for (const waiter of this.waiters) {
      if (!waiter.memory || !domainsOverlap(waiter.domains, domains)) continue;
      if (maintenance || (memory && waiter.memory.residency === "cold")) {
        waiter.memory.residency = "stale";
      }
      waiter.watcher?.refresh(residencyMayHaveChanged);
    }
  }

  private promote(internal: InternalDomainLease) {
    this.stopWatching(internal);
    this.waiters = this.waiters.filter((lease) => lease !== internal);
    this.holders.push(internal);
    internal.status = "holding";
    internal.preemptController = new AbortController();
    internal.preemptFired = false;

    const admit = internal.admit;
    internal.admit = null;
    internal.fail = null;
    admit?.();
  }

  private yieldLease(internal: InternalDomainLease): Promise<void> {
    if (!this.holders.includes(internal)) {
      return Promise.reject(
        new Error(`lease ${internal.id} called yield without holding`),
      );
    }

    this.holders = this.holders.filter((lease) => lease !== internal);
    this.recordRelease(internal);
    internal.status = "suspended";
    internal.watcher = internal.memory?.watch();
    this.waiters.push(internal);

    const promise = new Promise<void>((resolve, reject) => {
      internal.admit = () => resolve();
      internal.fail = (error) => reject(error);
    });

    this.refreshWaiters(internal);
    if (internal.memory) internal.memory.residency = "stale";
    this.scheduleAdmission();
    return promise;
  }

  private releaseLease(internal: InternalDomainLease) {
    if (internal.status === "settled") {
      return;
    }
    if (internal.status === "holding") this.recordRelease(internal);
    internal.status = "settled";
    this.holders = this.holders.filter((lease) => lease !== internal);
    this.waiters = this.waiters.filter((lease) => lease !== internal);
    this.detachListeners(internal);
    this.refreshWaiters(internal);
    this.scheduleAdmission();
  }

  private wireAbort(internal: InternalDomainLease) {
    const signal = internal.signal;
    if (!signal) {
      return;
    }
    const onAbort = () => this.abortLease(internal);
    internal.onAbort = onAbort;
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  private detachListeners(internal: InternalDomainLease) {
    this.stopWatching(internal);
    if (internal.signal && internal.onAbort) {
      internal.signal.removeEventListener("abort", internal.onAbort);
    }
    internal.onAbort = undefined;
  }

  private abortLease(internal: InternalDomainLease) {
    if (internal.status === "settled" || internal.kept) {
      return;
    }
    if (internal.status === "holding") {
      this.releaseLease(internal);
      return;
    }

    const reason = internal.signal?.reason;
    this.failWaiter(
      internal,
      reason instanceof MemoryPlanBlockedError
        ? reason
        : new ResourceLeaseAbortedError(internal.id),
    );
  }

  private failWaiter(internal: InternalDomainLease, error: Error) {
    internal.status = "settled";
    this.waiters = this.waiters.filter((lease) => lease !== internal);
    const fail = internal.fail;
    internal.admit = null;
    internal.fail = null;
    this.detachListeners(internal);
    fail?.(error);
    this.scheduleAdmission();
  }
}

export const computeDomainCoordinator = new ComputeDomainCoordinator();

export function attachLeaseRelease(
  response: Response,
  lease: { release(): void },
): Response {
  if (!response.body) {
    lease.release();
    return response;
  }

  const stream = observeBodyCompletion(response.body, () => lease.release());

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
