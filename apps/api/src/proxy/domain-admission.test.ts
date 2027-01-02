import {
  ApiProxySchedulerPlanRequestSchema,
  parseInstanceConcurrencyLimit,
  type ApiProxySchedulerPlanRequest,
} from "@arriero/core";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildDomainAdmissionDecider,
  parseInstanceParallelLimit,
} from "./domain-admission.js";
import type { DomainHolderView } from "./domain-coordinator.js";

test("parseInstanceParallelLimit reads --parallel/-np and rejects invalid values", () => {
  assert.equal(parseInstanceParallelLimit({ "--parallel": 4 }), 4);
  assert.equal(parseInstanceParallelLimit({ "--parallel": "8" }), 8);
  assert.equal(parseInstanceParallelLimit({ "-np": 2 }), 2);
  assert.equal(parseInstanceParallelLimit({}), undefined);
  assert.equal(parseInstanceParallelLimit({ "--parallel": 0 }), undefined);
  assert.equal(parseInstanceParallelLimit({ "--parallel": "nope" }), undefined);
});

test("parseInstanceConcurrencyLimit follows the engine descriptor", () => {
  assert.equal(
    parseInstanceConcurrencyLimit({
      kind: "llama-server",
      args: { "--parallel": 4 },
    }),
    4,
  );
  assert.equal(
    parseInstanceConcurrencyLimit({
      kind: "vllm",
      args: { "--max-num-seqs": "12", "--parallel": 99 },
    }),
    12,
  );
  assert.equal(
    parseInstanceConcurrencyLimit({
      kind: "vllm",
      args: { "--max-num-seqs": 64, "--max-num-active-seqs": 16 },
    }),
    16,
  );
  assert.equal(
    parseInstanceConcurrencyLimit({
      kind: "vllm",
      args: { "--max-num-active-seqs": "8" },
    }),
    8,
  );
  assert.equal(
    parseInstanceConcurrencyLimit({
      kind: "ktransformers",
      args: { "--max-running-requests": 7, "--parallel": 99 },
    }),
    7,
  );
  assert.equal(
    parseInstanceConcurrencyLimit({ kind: "rpc-worker", args: {} }),
    undefined,
  );
});

function target(input: {
  id: string;
  instanceId: string;
  priority: number;
  state: "unloaded" | "ready";
  bytes: number;
  preemptible?: boolean;
  activeRequests?: number;
}) {
  return {
    id: input.id,
    name: input.id,
    endpointId: `instance:${input.instanceId}`,
    instanceId: input.instanceId,
    model: input.id,
    role: "interactive" as const,
    priority: input.priority,
    preemptible: input.preemptible ?? true,
    saveSlotsBeforeUnload: false,
    slotIds: [],
    idleUnloadMs: null,
    draws: [{ poolId: "gpu0", bytes: input.bytes }],
    runtime: {
      targetId: input.id,
      kind: "managed-instance",
      endpointId: `instance:${input.instanceId}`,
      baseUrl: `http://127.0.0.1/${input.id}/v1`,
      instanceId: input.instanceId,
      model: input.id,
      state: input.state,
      activeRequests: input.activeRequests ?? 0,
      idleSince: null,
      lastRequestAt: null,
      savedSlotIds: [],
    },
  };
}

function planRequest(input: {
  requestedTargetId: string;
  usedByOthersBytes?: number;
  targets: ReturnType<typeof target>[];
}): ApiProxySchedulerPlanRequest {
  return ApiProxySchedulerPlanRequestSchema.parse({
    mode: "request",
    requestedTargetId: input.requestedTargetId,
    now: "2026-05-30T10:00:00.000Z",
    pools: [
      {
        poolId: "gpu0",
        kind: "gpu",
        budgetBytes: 100,
        usedByOthersBytes: input.usedByOthersBytes ?? 0,
      },
    ],
    targets: input.targets,
  });
}

function holder(input: {
  targetId: string;
  priority: number;
  running: boolean;
  preemptible?: boolean;
}): DomainHolderView {
  return {
    leaseId: `lease-${input.targetId}`,
    targetId: input.targetId,
    priority: input.priority,
    preemptible: input.preemptible ?? true,
    running: input.running,
  };
}

test("admits when the candidate fits with no holders", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "i",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
      ],
    }),
  });

  assert.deepEqual(decide({ domains: ["gpu0"], holders: [] }), {
    type: "admit",
  });
});

test("holds behind a strictly-higher-priority running holder", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        target({
          id: "peer",
          instanceId: "ip",
          priority: 500,
          state: "ready",
          activeRequests: 1,
          bytes: 50,
        }),
      ],
    }),
  });

  assert.deepEqual(
    decide({
      domains: ["gpu0"],
      holders: [holder({ targetId: "peer", priority: 500, running: true })],
    }),
    { type: "wait" },
  );
});

test("preempts a busy lower-priority holder that blocks the fit", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        target({
          id: "peer",
          instanceId: "ip",
          priority: 10,
          state: "ready",
          activeRequests: 1,
          bytes: 70,
        }),
      ],
    }),
  });

  assert.deepEqual(
    decide({
      domains: ["gpu0"],
      holders: [holder({ targetId: "peer", priority: 10, running: true })],
    }),
    { type: "preempt", leaseIds: ["lease-peer"] },
  );
});

test("preemption follows aliases of the victim without interrupting another router model", () => {
  const peer = (id: string, model: string) => ({
    ...target({
      id,
      instanceId: "router",
      priority: 10,
      state: "ready",
      bytes: 70,
    }),
    model,
  });
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        peer("representative", "small"),
        peer("alias", "small"),
        peer("other", "large"),
      ],
    }),
  });
  const holders = ["alias", "other"].map((targetId) =>
    holder({ targetId, priority: 10, running: true }),
  );
  assert.deepEqual(decide({ domains: ["gpu0"], holders }), {
    type: "preempt",
    leaseIds: ["lease-alias"],
  });
});

test("a delegated holder keeps its own priority on the instance it shares with a local target", () => {
  const peer = (id: string) =>
    target({
      id,
      instanceId: id,
      priority: 10,
      state: "ready",
      bytes: 45,
      activeRequests: 1,
    });
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        peer("shared"),
        peer("zlocal"),
      ],
    }),
  });
  const local = holder({ targetId: "zlocal", priority: 10, running: true });
  const delegated = (priority: number) => ({
    ...holder({ targetId: "serve:shared", priority, running: true }),
    instanceId: "shared",
    model: "shared",
  });
  const withDelegated = (priority: number) =>
    decide({ domains: ["gpu0"], holders: [delegated(priority), local] });
  assert.deepEqual(withDelegated(100), {
    type: "preempt",
    leaseIds: ["lease-zlocal"],
  });
  assert.deepEqual(withDelegated(5), {
    type: "preempt",
    leaseIds: ["lease-serve:shared"],
  });
  assert.deepEqual(
    decide({
      domains: ["gpu0"],
      holders: [delegated(100), { ...local, priority: 100 }],
    }),
    { type: "wait" },
  );
});

function routerDecision(activeRequests: number, allowBusyEviction: boolean) {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        target({
          id: "small",
          instanceId: "router",
          priority: 10,
          state: "ready",
          bytes: 70,
          activeRequests,
        }),
      ],
    }),
  });
  return (model: string | null) =>
    decide({
      domains: ["gpu0"],
      holders: [
        {
          ...holder({ targetId: "serve:router", priority: 10, running: true }),
          instanceId: "router",
          model,
        },
      ],
    });
}

test("a delegated holder yields only the router model it runs", () => {
  const delegated = routerDecision(1, true);
  assert.deepEqual(delegated("small"), {
    type: "preempt",
    leaseIds: ["lease-serve:router"],
  });
  assert.deepEqual(delegated("large"), { type: "wait" });
  assert.deepEqual(delegated(null), { type: "wait" });
});

test("a delegated lease marks its router busy before slots or the model list reflect it", () => {
  const ordinary = routerDecision(0, false);
  const fusion = routerDecision(0, true);
  assert.deepEqual(ordinary("small"), { type: "wait" });
  assert.deepEqual(fusion("small"), {
    type: "preempt",
    leaseIds: ["lease-serve:router"],
  });
  for (const model of ["large", null]) {
    assert.deepEqual(ordinary(model), { type: "wait" });
    assert.deepEqual(fusion(model), { type: "wait" });
  }
});

test("admits once the preempted holder is suspended (memory freed)", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        target({
          id: "peer",
          instanceId: "ip",
          priority: 10,
          state: "ready",
          activeRequests: 1,
          bytes: 70,
        }),
      ],
    }),
  });

  assert.deepEqual(
    decide({
      domains: ["gpu0"],
      holders: [holder({ targetId: "peer", priority: 10, running: false })],
    }),
    { type: "admit" },
  );
});

test("waits when immovable usage leaves no room", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      usedByOthersBytes: 80,
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
      ],
    }),
  });

  assert.deepEqual(decide({ domains: ["gpu0"], holders: [] }), {
    type: "wait",
  });
});

test("waits when the busy obstacle is not a holder this coordinator controls", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "ic",
          priority: 100,
          state: "unloaded",
          bytes: 50,
        }),
        target({
          id: "peer",
          instanceId: "ip",
          priority: 10,
          state: "ready",
          activeRequests: 1,
          bytes: 70,
        }),
      ],
    }),
  });

  assert.deepEqual(decide({ domains: ["gpu0"], holders: [] }), {
    type: "wait",
  });
});

test("waits when the candidate is at its --parallel concurrency cap", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    parallelLimit: 1,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "i",
          priority: 100,
          state: "ready",
          bytes: 50,
        }),
      ],
    }),
  });

  assert.deepEqual(
    decide({
      domains: ["gpu0"],
      holders: [holder({ targetId: "cand", priority: 100, running: true })],
    }),
    { type: "wait" },
  );
});

test("admits a same-target request below the --parallel concurrency cap", () => {
  const decide = buildDomainAdmissionDecider({
    candidateTargetId: "cand",
    candidatePriority: 100,
    allowBusyEviction: true,
    parallelLimit: 2,
    planRequest: planRequest({
      requestedTargetId: "cand",
      targets: [
        target({
          id: "cand",
          instanceId: "i",
          priority: 100,
          state: "ready",
          bytes: 50,
        }),
      ],
    }),
  });

  assert.deepEqual(
    decide({
      domains: ["gpu0"],
      holders: [holder({ targetId: "cand", priority: 100, running: true })],
    }),
    { type: "admit" },
  );
});
