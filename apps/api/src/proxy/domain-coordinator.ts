import { observeBodyCompletion } from "./body-completion.js";
import { newId } from "../utils/id.js";

export type DomainHolderView = {
  leaseId: string;
  targetId: string;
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

export type DomainLeaseMemory = {
  instanceId: string;
  residency: "resident" | "cold" | "stale";
  displacedInstances: ReadonlySet<string>;
};

export type DomainLeaseRequest = {
  domains: string[];
  targetId: string;
  requestId?: string | undefined;
  memory?: DomainLeaseMemory | undefined;
  watchWhileWaiting?: (() => () => void) | undefined;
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
  release(): void;
};

export class ResourceLeaseAbortedError extends Error {
  constructor(readonly leaseId: string) {
    super(`resource lease ${leaseId} was aborted before admission`);
    this.name = "ResourceLeaseAbortedError";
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
  watchWhileWaiting: DomainLeaseRequest["watchWhileWaiting"];
  stopWatching: (() => void) | undefined;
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
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  admit: (() => void) | null;
  fail: ((error: Error) => void) | null;
  lease: DomainLease;
};

function domainsOverlap(left: string[], right: string[]): boolean {
  return left.some((domain) => right.includes(domain));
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
      internal.stopWatching = internal.watchWhileWaiting?.();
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

  tryAcquireMaintenance(
    domains: string[],
    options?: { idleUnload: boolean },
  ): DomainLease | null {
    const leases = options?.idleUnload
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
      watchWhileWaiting: request.watchWhileWaiting,
      stopWatching: undefined,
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
      release: () => this.releaseLease(internal),
    };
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
      const suspended = pending.filter((lease) => lease.status === "suspended");
      for (const candidate of candidates) {
        const overlapping = this.holdersOnDomains(candidate.domains);
        const memory = candidate.memory;
        if (memory) {
          if (memory.residency === "stale" || draining.has(memory.instanceId))
            continue;
          if (
            candidate.status === "suspended" &&
            candidate.watchWhileWaiting &&
            overlapping.some((holder) => holder.priority > candidate.priority)
          ) {
            memory.residency = "stale";
            continue;
          }
          if (
            memory.residency === "resident" &&
            overlapping.some((holder) =>
              holder.memory?.displacedInstances.has(memory.instanceId),
            )
          ) {
            if (candidate.watchWhileWaiting) memory.residency = "stale";
            continue;
          }
        }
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
        const decision = candidate.decide({
          domains: candidate.domains,
          holders: [...yielded, ...overlapping].map((holder) => ({
            leaseId: holder.id,
            targetId: holder.targetId,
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
        if (memory && now - candidate.enqueuedAt >= this.swapFairnessMs) {
          for (const id of memory.displacedInstances) draining.add(id);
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

  private promote(internal: InternalDomainLease) {
    internal.stopWatching?.();
    internal.stopWatching = undefined;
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
    internal.status = "suspended";
    if (internal.memory && internal.watchWhileWaiting) {
      internal.memory.residency = "stale";
      internal.stopWatching = internal.watchWhileWaiting();
    }
    this.waiters.push(internal);

    const promise = new Promise<void>((resolve, reject) => {
      internal.admit = () => resolve();
      internal.fail = (error) => reject(error);
    });

    this.scheduleAdmission();
    return promise;
  }

  private releaseLease(internal: InternalDomainLease) {
    if (internal.status === "settled") {
      return;
    }
    internal.status = "settled";
    this.holders = this.holders.filter((lease) => lease !== internal);
    this.waiters = this.waiters.filter((lease) => lease !== internal);
    this.detachListeners(internal);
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
    internal.stopWatching?.();
    internal.stopWatching = undefined;
    if (internal.signal && internal.onAbort) {
      internal.signal.removeEventListener("abort", internal.onAbort);
    }
    internal.onAbort = undefined;
  }

  private abortLease(internal: InternalDomainLease) {
    if (internal.status === "settled") {
      return;
    }
    if (internal.status === "holding") {
      this.releaseLease(internal);
      return;
    }

    internal.status = "settled";
    this.waiters = this.waiters.filter((lease) => lease !== internal);
    const fail = internal.fail;
    internal.admit = null;
    internal.fail = null;
    this.detachListeners(internal);
    fail?.(new ResourceLeaseAbortedError(internal.id));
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
