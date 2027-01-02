import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ComputeDomainCoordinator,
  instanceSlotDomain,
  MemoryPlanBlockedError,
  ResourceLeaseAbortedError,
  type DomainAdmissionContext,
  type DomainAdmissionDecision,
  type DomainLease,
  type DomainLeaseMemory,
} from "./domain-coordinator.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => {
      state.done = true;
      state.value = value;
    },
    (error) => {
      state.done = true;
      state.error = error;
    },
  );
  return state;
}

const alwaysAdmit = (): DomainAdmissionDecision => ({ type: "admit" });

const admitIfNoRunning = (
  context: DomainAdmissionContext,
): DomainAdmissionDecision =>
  context.holders.some((holder) => holder.running)
    ? { type: "wait" }
    : { type: "admit" };

function preemptLowerElseWait(myPriority: number) {
  return (context: DomainAdmissionContext): DomainAdmissionDecision => {
    const running = context.holders.filter((holder) => holder.running);
    if (running.some((holder) => holder.priority >= myPriority)) {
      return { type: "wait" };
    }
    const victims = running.filter(
      (holder) => holder.preemptible && holder.priority < myPriority,
    );
    if (victims.length > 0) {
      return { type: "preempt", leaseIds: victims.map((v) => v.leaseId) };
    }
    return { type: "admit" };
  };
}

function req(input: {
  domains?: string[];
  targetId: string;
  priority: number;
  preemptible?: boolean;
  continuation?: boolean;
  decide: (context: DomainAdmissionContext) => DomainAdmissionDecision;
  signal?: AbortSignal;
}) {
  return {
    domains: input.domains ?? ["gpu0"],
    targetId: input.targetId,
    priority: input.priority,
    preemptible: input.preemptible ?? false,
    continuation: input.continuation ?? false,
    decide: input.decide,
    signal: input.signal,
  };
}

for (const domains of [[], ["gpu0"]]) {
  test(
    "instance slots across aliases with " +
      (domains.length ? "declared" : "no") +
      " memory draws",
    async () => {
      const coord = new ComputeDomainCoordinator();
      const request = (targetId: string, instance = "model") => ({
        ...req({ targetId, domains, priority: 100, decide: alwaysAdmit }),
        slots: { instance, limit: 1 },
      });
      const first = await coord.acquire(request("chat"));
      const other = await coord.acquire(request("other", "neighbor"));
      const cancelled = new AbortController();
      const waiting = coord.acquire({
        ...request("cancelled"),
        signal: cancelled.signal,
      });
      cancelled.abort();
      await assert.rejects(waiting, ResourceLeaseAbortedError);
      await assert.rejects(
        coord.acquire({
          ...request("aborted", "free"),
          signal: cancelled.signal,
        }),
        ResourceLeaseAbortedError,
      );
      const second = track(coord.acquire(request("fusion")));
      await flush();
      assert.equal(second.done, false);
      assert.equal(
        coord.tryAcquireMaintenance([instanceSlotDomain("model")]),
        null,
      );
      first.release();
      await flush();
      assert.ok(second.value);
      second.value.release();
      other.release();
      assert.equal(coord.wantedTargetIds().size, 0);
    },
  );
}

test("admits multiple coexisting holders on the same domain", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({ targetId: "a", priority: 100, decide: alwaysAdmit }),
  );
  const b = await coord.acquire(
    req({ targetId: "b", priority: 100, decide: alwaysAdmit }),
  );

  assert.equal(a.targetId, "a");
  assert.equal(b.targetId, "b");
  assert.deepEqual([...coord.busyTargetIds()].sort(), ["a", "b"]);
});

test("an exclusive policy serializes and admits the next on release", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({ targetId: "a", priority: 100, decide: admitIfNoRunning }),
  );
  const bState = track(
    coord.acquire(
      req({ targetId: "b", priority: 100, decide: admitIfNoRunning }),
    ),
  );

  await flush();
  assert.equal(bState.done, false);

  a.release();
  await flush();
  assert.equal(bState.done, true);
});

test("preempts a preemptible holder and resumes it after the preemptor", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({
      targetId: "a",
      priority: 100,
      preemptible: true,
      decide: admitIfNoRunning,
    }),
  );
  assert.equal(a.preemptSignal.aborted, false);

  const bState = track(
    coord.acquire(
      req({ targetId: "b", priority: 500, decide: preemptLowerElseWait(500) }),
    ),
  );
  await flush();

  assert.equal(a.preemptSignal.aborted, true);
  assert.equal(bState.done, false);

  const resumeState = track(a.yield());
  await flush();

  assert.equal(bState.done, true);
  const b = bState.value as DomainLease;
  assert.equal(resumeState.done, false);

  b.release();
  await flush();
  assert.equal(resumeState.done, true);
});

test("a yielded memory lease rechecks residency after the preemptor leaves and detaches on abort", async () => {
  const coord = new ComputeDomainCoordinator();
  const client = new AbortController();
  let watching = 0;
  const memory: DomainLeaseMemory = {
    instanceId: "background",
    residency: "resident",
    displacedInstances: new Set(),
    canDrainBy: () => true,
    watch() {
      watching++;
      return {
        refresh: () => undefined,
        stop: () => {
          watching--;
        },
      };
    },
  };
  const background = await coord.acquire({
    ...req({
      targetId: "background",
      priority: 1,
      preemptible: true,
      decide: admitIfNoRunning,
      signal: client.signal,
    }),
    memory,
  });
  const incoming = coord.acquire(
    req({ targetId: "fusion", priority: 10, decide: preemptLowerElseWait(10) }),
  );
  assert.ok(background.preemptSignal.aborted);
  const resume = track(background.yield());
  const fusion = await incoming;
  assert.equal(watching, 1);
  memory.residency = "resident";
  coord.scheduleAdmission();
  fusion.release();
  await flush();
  assert.equal(resume.done, false);
  memory.residency = "cold";
  coord.scheduleAdmission();
  await flush();
  assert.equal(resume.done, true);
  assert.equal(watching, 0);
  const again = background.yield();
  assert.equal(watching, 1);
  client.abort();
  await assert.rejects(again, ResourceLeaseAbortedError);
  assert.equal(watching, 0);
  assert.equal(coord.wantedTargetIds().size, 0);
});

test("holds a lower-priority newcomer while a higher-priority holder runs", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({ targetId: "a", priority: 500, decide: alwaysAdmit }),
  );
  const bState = track(
    coord.acquire(
      req({ targetId: "b", priority: 100, decide: preemptLowerElseWait(100) }),
    ),
  );

  await flush();
  assert.equal(bState.done, false);
  assert.equal(a.preemptSignal.aborted, false);

  a.release();
  await flush();
  assert.equal(bState.done, true);
});

test("does not preempt a non-preemptible holder even when asked", async () => {
  const coord = new ComputeDomainCoordinator();
  const preemptRunning = (
    context: DomainAdmissionContext,
  ): DomainAdmissionDecision => {
    const running = context.holders.filter((holder) => holder.running);
    return running.length > 0
      ? { type: "preempt", leaseIds: running.map((holder) => holder.leaseId) }
      : { type: "admit" };
  };

  const a = await coord.acquire(
    req({
      targetId: "a",
      priority: 100,
      preemptible: false,
      decide: alwaysAdmit,
    }),
  );
  const bState = track(
    coord.acquire(
      req({ targetId: "b", priority: 500, decide: preemptRunning }),
    ),
  );

  await flush();
  assert.equal(a.preemptSignal.aborted, false);
  assert.equal(bState.done, false);

  a.release();
  await flush();
  assert.equal(bState.done, true);
});

test("disjoint domains run in parallel; overlapping domains contend", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({
      targetId: "a",
      domains: ["gpu0", "gpu1"],
      priority: 100,
      decide: admitIfNoRunning,
    }),
  );

  const disjoint = await coord.acquire(
    req({
      targetId: "disjoint",
      domains: ["gpu2"],
      priority: 100,
      decide: admitIfNoRunning,
    }),
  );
  assert.equal(disjoint.targetId, "disjoint");

  const overlapState = track(
    coord.acquire(
      req({
        targetId: "overlap",
        domains: ["gpu1"],
        priority: 100,
        decide: admitIfNoRunning,
      }),
    ),
  );
  await flush();
  assert.equal(overlapState.done, false);

  a.release();
  await flush();
  assert.equal(overlapState.done, true);
});

test("aborting a waiting lease rejects and removes it", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({ targetId: "a", priority: 100, decide: admitIfNoRunning }),
  );
  const controller = new AbortController();
  const waiterState = track(
    coord.acquire(
      req({
        targetId: "b",
        priority: 100,
        decide: admitIfNoRunning,
        signal: controller.signal,
      }),
    ),
  );

  await flush();
  assert.equal(waiterState.done, false);

  controller.abort();
  await flush();
  assert.equal(waiterState.done, true);
  assert.ok(waiterState.error instanceof ResourceLeaseAbortedError);

  a.release();
  await flush();
});

test("busyTargetIds reports running holders only, not waiters or maintenance", async () => {
  const coord = new ComputeDomainCoordinator();
  const a = await coord.acquire(
    req({ targetId: "a", priority: 100, decide: admitIfNoRunning }),
  );
  track(
    coord.acquire(
      req({ targetId: "b", priority: 100, decide: admitIfNoRunning }),
    ),
  );
  await flush();

  assert.deepEqual([...coord.busyTargetIds()], ["a"]);
  a.release();
});

test("tryAcquireMaintenance succeeds only when the domains are idle and blocks acquires", async () => {
  const coord = new ComputeDomainCoordinator();

  const maintenance = coord.tryAcquireMaintenance(["gpu0"]);
  assert.ok(maintenance);
  assert.deepEqual([...coord.busyTargetIds()], []);

  const waiterState = track(
    coord.acquire(req({ targetId: "a", priority: 100, decide: alwaysAdmit })),
  );
  await flush();
  assert.equal(waiterState.done, false);
  assert.equal(coord.tryAcquireMaintenance(["gpu0"]), null);

  maintenance?.release();
  await flush();
  assert.equal(waiterState.done, true);
});

test("only idle unload can pass a waiter and it still excludes live leases", async () => {
  const coord = new ComputeDomainCoordinator();
  let ready = false;
  const pending = track(
    coord.acquire({
      ...req({
        targetId: "next",
        priority: 100,
        decide: () => (ready ? { type: "admit" } : { type: "wait" }),
      }),
      requestId: "request",
    }),
  );
  assert.deepEqual([...coord.waitingRequestIds()], ["request"]);
  assert.equal(coord.tryAcquireMaintenance(["gpu0"]), null);
  const idle = coord.tryAcquireMaintenance(["gpu0"], { ignoreWaiters: true });
  assert.ok(idle);
  ready = true;
  coord.scheduleAdmission();
  await flush();
  assert.equal(pending.done, false);
  idle.release();
  await flush();
  assert.ok(pending.value);
  assert.equal(coord.waitingRequestIds().size, 0);
  assert.equal(
    coord.tryAcquireMaintenance(["gpu0"], { ignoreWaiters: true }),
    null,
  );
  pending.value.release();
});

const leaseMemory = (
  instanceId: string,
  residency: DomainLeaseMemory["residency"],
  overrides: {
    displaces?: string[];
    refresh?: (discardPendingRead: boolean) => void;
  } = {},
): DomainLeaseMemory => ({
  instanceId,
  residency,
  displacedInstances: new Set(overrides.displaces),
  canDrainBy: () => true,
  watch: () => ({
    refresh: overrides.refresh ?? (() => undefined),
    stop: () => undefined,
  }),
});

test("a cold waiter cannot use the fit it saw while a higher priority model was loading", async () => {
  const coord = new ComputeDomainCoordinator();
  const loading = await coord.acquire({
    ...req({ targetId: "a", priority: 150, decide: alwaysAdmit }),
    memory: leaseMemory("a", "cold"),
  });
  const refreshes: boolean[] = [];
  const memory = leaseMemory("b", "cold", {
    refresh: (discard) => refreshes.push(discard),
  });
  let fits = true;
  const waiting = track(
    coord.acquire({
      ...req({
        targetId: "b",
        priority: 100,
        decide: (context) =>
          fits ? admitIfNoRunning(context) : { type: "wait" },
      }),
      memory,
    }),
  );
  loading.release();
  await flush();
  assert.deepEqual(refreshes, [true]);
  assert.equal(waiting.done, false);
  assert.equal(memory.residency, "stale");
  fits = false;
  memory.residency = "cold";
  coord.scheduleAdmission();
  const idle = coord.tryAcquireMaintenance(["gpu0"], { ignoreWaiters: true });
  assert.ok(idle);
  idle.release();
  fits = true;
  memory.residency = "cold";
  coord.scheduleAdmission();
  await flush();
  assert.ok(waiting.value);
  waiting.value.release();
});

test("a model that yields after a cold start discards older probes", async () => {
  const coord = new ComputeDomainCoordinator();
  const refreshes: string[] = [];
  const memory = (
    instanceId: string,
    residency: DomainLeaseMemory["residency"],
  ) =>
    leaseMemory(instanceId, residency, {
      refresh: (discard) => refreshes.push(`${instanceId}:${discard}`),
    });
  const started = memory("a", "cold");
  const lease = await coord.acquire({
    ...req({
      targetId: "a",
      priority: 10,
      preemptible: true,
      decide: alwaysAdmit,
    }),
    memory: started,
  });
  const abort = new AbortController();
  const waiting = coord.acquire({
    ...req({
      targetId: "b",
      priority: 100,
      decide: alwaysAdmit,
      signal: abort.signal,
    }),
    memory: memory("b", "stale"),
  });
  void lease.yield();
  assert.deepEqual(refreshes, ["b:true", "a:true"]);
  assert.equal(started.residency, "stale");
  lease.release();
  abort.abort();
  await assert.rejects(waiting, ResourceLeaseAbortedError);
});

test("waiters refresh when an instance goes idle or maintenance ends", async () => {
  const coord = new ComputeDomainCoordinator();
  const resident = (domains = ["gpu0"]) =>
    coord.acquire({
      ...req({ domains, targetId: "a", priority: 100, decide: alwaysAdmit }),
      memory: leaseMemory("a", "resident"),
    });
  const refreshes: boolean[] = [];
  const abort = new AbortController();
  assert.equal(coord.releasedAt("a"), -Infinity);
  const first = await resident();
  const second = await resident();
  const waiting = coord.acquire({
    ...req({
      targetId: "b",
      priority: 100,
      decide: () => ({ type: "wait" }),
      signal: abort.signal,
    }),
    memory: leaseMemory("b", "cold", {
      displaces: ["a"],
      refresh: (discard) => refreshes.push(discard),
    }),
  });
  first.release();
  assert.deepEqual(refreshes, []);
  const before = performance.now();
  second.release();
  assert.deepEqual(refreshes, [false]);
  assert.ok(coord.releasedAt("a") >= before);
  (await resident(["gpu1"])).release();
  assert.deepEqual(refreshes, [false]);
  coord.tryAcquireMaintenance(["gpu0"], { ignoreWaiters: true })?.release();
  assert.deepEqual(refreshes, [false, true]);
  abort.abort();
  await assert.rejects(waiting, ResourceLeaseAbortedError);
});

test("a starved switch drains only its victims and cancellation unblocks their aliases", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const coord = new ComputeDomainCoordinator();
  const resident = (targetId: string, instanceId = "a", priority = 100) =>
    coord.acquire({
      ...req({ targetId, priority, decide: alwaysAdmit }),
      memory: leaseMemory(instanceId, "resident"),
    });
  const first = await resident("a");
  const abort = new AbortController();
  const swap = coord.acquire({
    ...req({
      targetId: "b",
      priority: 100,
      decide: () => ({ type: "wait" }),
      signal: abort.signal,
    }),
    memory: leaseMemory("b", "cold", { displaces: ["a"] }),
  });
  (await resident("a")).release();
  t.mock.timers.tick(2000);
  const refill = track(resident("alias"));
  const other = await resident("c", "c");
  const urgent = await resident("urgent", "a", 200);
  assert.equal(refill.done, false);
  first.release();
  urgent.release();
  other.release();
  await flush();
  assert.equal(refill.done, false);
  abort.abort();
  await assert.rejects(swap, ResourceLeaseAbortedError);
  assert.ok(refill.value);
  refill.value.release();
});

test("a waiting switch keeps lower priorities off the instance it displaces", async () => {
  const coord = new ComputeDomainCoordinator();
  const resident = (targetId: string, instanceId: string, priority: number) =>
    coord.acquire({
      ...req({ targetId, priority, decide: alwaysAdmit }),
      memory: leaseMemory(instanceId, "resident"),
    });
  const running = await resident("a", "a", 10);
  const abort = new AbortController();
  const swap = coord.acquire({
    ...req({
      targetId: "b",
      priority: 100,
      decide: () => ({ type: "wait" }),
      signal: abort.signal,
    }),
    memory: leaseMemory("b", "cold", { displaces: ["a"] }),
  });
  const refill = track(resident("a", "a", 10));
  (await resident("c", "c", 10)).release();
  (await resident("alias", "a", 100)).release();
  await flush();
  assert.equal(refill.done, false);
  running.release();
  await flush();
  assert.equal(refill.done, false);
  abort.abort();
  await assert.rejects(swap, ResourceLeaseAbortedError);
  assert.ok(refill.value);
  refill.value.release();
});

test("lower priorities wait until a higher one has rechecked memory", async () => {
  const coord = new ComputeDomainCoordinator();
  const urgent = leaseMemory("b", "stale");
  const waiting = track(
    coord.acquire({
      ...req({ targetId: "b", priority: 100, decide: admitIfNoRunning }),
      memory: urgent,
    }),
  );
  const resident = (priority: number, domains = ["gpu0"]) =>
    coord.acquire({
      ...req({ domains, targetId: "a", priority, decide: admitIfNoRunning }),
      memory: leaseMemory("a", "resident"),
    });
  const refill = track(resident(10));
  (await resident(10, ["gpu1"])).release();
  (await resident(100)).release();
  await flush();
  assert.equal(refill.done, false);
  urgent.residency = "cold";
  coord.scheduleAdmission();
  await flush();
  assert.ok(waiting.value);
  assert.equal(refill.done, false);
  waiting.value.release();
  await flush();
  assert.ok(refill.value);
  refill.value.release();
});

test("a canceled lease is kept until the work done under it returns", async () => {
  const coord = new ComputeDomainCoordinator();
  const abort = new AbortController();
  const lease = await coord.acquire(
    req({
      targetId: "a",
      priority: 100,
      decide: alwaysAdmit,
      signal: abort.signal,
    }),
  );
  let finish: () => void = () => undefined;
  const work = lease.keepDuring(
    () =>
      new Promise<string>((resolve) => {
        finish = () => resolve("unloaded");
      }),
  );
  const next = track(
    coord.acquire(
      req({ targetId: "b", priority: 100, decide: admitIfNoRunning }),
    ),
  );
  abort.abort();
  await flush();
  assert.equal(next.done, false);
  assert.ok(coord.busyTargetIds().has("a"));
  finish();
  assert.equal(await work, "unloaded");
  await flush();
  assert.ok(next.value);
  lease.release();
  assert.deepEqual([...coord.busyTargetIds()], ["b"]);
  next.value.release();
});

test("only waiters that cannot fit by the drain deadline are refused", async () => {
  const coord = new ComputeDomainCoordinator();
  const wait = (targetId: string, readyAt: number, domains = ["gpu0"]) =>
    track(
      coord.acquire({
        ...req({
          domains,
          targetId,
          priority: 100,
          decide: () => ({ type: "wait" }),
        }),
        memory: {
          ...leaseMemory(targetId, "cold"),
          canDrainBy: (deadline) => readyAt <= deadline,
        },
      }),
    );
  const running = await coord.acquire(
    req({ targetId: "a", priority: 100, decide: alwaysAdmit }),
  );
  const stalled = wait("stalled", 110);
  const fitting = wait("fitting", 90);
  const elsewhere = wait("elsewhere", 110, ["gpu1"]);
  assert.equal(coord.hasStalledWaiters(["gpu0"], 100), false);
  running.release();
  assert.equal(coord.hasStalledWaiters(["gpu0"], 100), true);
  const refusal = new MemoryPlanBlockedError("reserved");
  coord.refuseStalledWaiters(["gpu0"], 100, refusal);
  await flush();
  assert.equal(stalled.error, refusal);
  assert.equal(fitting.done, false);
  assert.equal(elsewhere.done, false);
  assert.equal(coord.hasStalledWaiters(["gpu0"], 100), false);
});

const admitIfUnderTwo = (
  context: DomainAdmissionContext,
): DomainAdmissionDecision =>
  context.holders.filter((holder) => holder.running).length < 2
    ? { type: "admit" }
    : { type: "wait" };

test("prefers a resident (affine) waiter over a swap waiter at equal priority", async () => {
  const coord = new ComputeDomainCoordinator();
  const resident = await coord.acquire(
    req({ targetId: "x", priority: 100, decide: admitIfUnderTwo }),
  );
  const filler = await coord.acquire(
    req({ targetId: "z", priority: 100, decide: admitIfUnderTwo }),
  );

  const swap = track(
    coord.acquire(
      req({ targetId: "y", priority: 100, decide: admitIfUnderTwo }),
    ),
  );
  const affine = track(
    coord.acquire(
      req({ targetId: "x", priority: 100, decide: admitIfUnderTwo }),
    ),
  );
  await flush();
  assert.equal(swap.done, false);
  assert.equal(affine.done, false);

  filler.release();
  await flush();
  assert.equal(affine.done, true);
  assert.equal(swap.done, false);

  resident.release();
  (affine.value as DomainLease | undefined)?.release();
  await flush();
  assert.equal(swap.done, true);
});

test("a starved swap waiter overrides affinity once past the fairness window", async () => {
  const coord = new ComputeDomainCoordinator(0);
  const resident = await coord.acquire(
    req({ targetId: "x", priority: 100, decide: admitIfUnderTwo }),
  );
  const filler = await coord.acquire(
    req({ targetId: "z", priority: 100, decide: admitIfUnderTwo }),
  );

  const swap = track(
    coord.acquire(
      req({ targetId: "y", priority: 100, decide: admitIfUnderTwo }),
    ),
  );
  const affine = track(
    coord.acquire(
      req({ targetId: "x", priority: 100, decide: admitIfUnderTwo }),
    ),
  );
  await flush();

  filler.release();
  await flush();
  assert.equal(swap.done, true);
  assert.equal(affine.done, false);

  resident.release();
  (swap.value as DomainLease | undefined)?.release();
  await flush();
  assert.equal(affine.done, true);
});

async function queueBehindHolder(coord: ComputeDomainCoordinator) {
  const holder = await coord.acquire(
    req({ targetId: "x", priority: 100, decide: admitIfNoRunning }),
  );
  const fresh = track(
    coord.acquire(
      req({ targetId: "x", priority: 100, decide: admitIfNoRunning }),
    ),
  );
  const continuation = track(
    coord.acquire(
      req({
        targetId: "x",
        priority: 100,
        continuation: true,
        decide: admitIfNoRunning,
      }),
    ),
  );
  await flush();
  assert.equal(fresh.done, false);
  assert.equal(continuation.done, false);
  holder.release();
  await flush();
  return { fresh, continuation };
}

test("a tool continuation overtakes an earlier fresh waiter of equal priority", async () => {
  const { fresh, continuation } = await queueBehindHolder(
    new ComputeDomainCoordinator(),
  );
  assert.equal(continuation.done, true);
  assert.equal(fresh.done, false);

  (continuation.value as DomainLease | undefined)?.release();
  await flush();
  assert.equal(fresh.done, true);
});

test("a fresh waiter starved past the continuation fairness window keeps its turn", async () => {
  const { fresh, continuation } = await queueBehindHolder(
    new ComputeDomainCoordinator(2000, 0),
  );
  assert.equal(fresh.done, true);
  assert.equal(continuation.done, false);

  (fresh.value as DomainLease | undefined)?.release();
  await flush();
  assert.equal(continuation.done, true);
});

test("priority outranks the continuation preference", async () => {
  const coord = new ComputeDomainCoordinator();
  const holder = await coord.acquire(
    req({ targetId: "x", priority: 100, decide: admitIfNoRunning }),
  );
  const continuation = track(
    coord.acquire(
      req({
        targetId: "x",
        priority: 100,
        continuation: true,
        decide: admitIfNoRunning,
      }),
    ),
  );
  const urgent = track(
    coord.acquire(
      req({ targetId: "x", priority: 200, decide: admitIfNoRunning }),
    ),
  );
  await flush();
  holder.release();
  await flush();
  assert.equal(urgent.done, true);
  assert.equal(continuation.done, false);

  (urgent.value as DomainLease | undefined)?.release();
  await flush();
  assert.equal(continuation.done, true);
});

test("a fresh waiter starving on another domain keeps the continuation preference", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const coord = new ComputeDomainCoordinator();
  const busyElsewhere = await coord.acquire(
    req({
      domains: ["gpu1"],
      targetId: "y",
      priority: 100,
      decide: admitIfNoRunning,
    }),
  );
  const starvedElsewhere = track(
    coord.acquire(
      req({
        domains: ["gpu1"],
        targetId: "y",
        priority: 100,
        decide: admitIfNoRunning,
      }),
    ),
  );
  t.mock.timers.tick(10_000);

  const { fresh, continuation } = await queueBehindHolder(coord);
  assert.equal(continuation.done, true);
  assert.equal(fresh.done, false);
  assert.equal(starvedElsewhere.done, false);

  (continuation.value as DomainLease | undefined)?.release();
  busyElsewhere.release();
  await flush();
  assert.equal(fresh.done, true);
  assert.equal(starvedElsewhere.done, true);
});
