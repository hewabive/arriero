import {
  ApiProxyInflightRequestSchema,
  InstanceHealthSummarySchema,
  type ApiEndpointRecord,
  type ApiProxyRuntimeMetadataRecord,
  type ApiProxyTargetRecord,
  type Instance,
  type InstanceHealthSummary,
  type EndpointProbe,
} from "@arriero/core";
import assert from "node:assert/strict";
import test from "node:test";

import { ApiProxyInflightRegistry } from "./inflight.js";
import {
  mayHoldUnseenModel,
  unclaimedRouterModelTargets,
} from "./router-residents.js";
import {
  buildApiProxyRuntimeSnapshot,
  resetApiProxyRuntimeTrackers,
  setApiProxySavedSlotIds,
} from "./runtime.js";
import { targetsByInstanceId } from "./targets.js";

function endpoint(body: unknown, ok = true): EndpointProbe {
  return {
    ok,
    url: "http://127.0.0.1:8080/test",
    status: ok ? 200 : 500,
    latencyMs: 1,
    body,
  };
}

function instance(name = "instance-a"): Instance {
  return {
    name,
    kind: "llama-server",
    rpcWorkers: [],
    binaryPath: "/tmp/llama-server",
    binaryPathRefId: "bin-a",
    args: {},
    env: {},
    memory: [],
    status: "running",
    pid: 100,
  };
}

function target(
  input: {
    id?: string;
    endpointId?: string;
    model?: string | null;
  } = {},
): ApiProxyTargetRecord {
  return {
    id: input.id ?? "target-a",
    name: "Target A",
    endpointId: input.endpointId ?? "instance:instance-a",
    model: input.model === undefined ? "chat" : input.model,
    role: "interactive",
    priority: 100,
    preemptible: true,
    saveSlotsBeforeUnload: false,
    slotIds: [],
    idleUnloadMs: null,
  };
}

function apiEndpoint(
  input: {
    id?: string;
    baseUrl?: string;
    kind?: ApiEndpointRecord["kind"];
    instanceId?: string | null;
    nodeId?: string | null;
    enabled?: boolean;
  } = {},
): ApiEndpointRecord {
  return {
    id: input.id ?? "instance:instance-a",
    name: "Instance A",
    enabled: input.enabled ?? true,
    kind: input.kind ?? "managed-instance",
    baseUrl: input.baseUrl ?? "http://127.0.0.1:8080/v1",
    profile: "openai",
    reasoning: null,
    apiKeyEnvVar: null,
    authHeaderName: null,
    extraHeaders: {},
    passthrough: false,
    streamTerminal: null,
    streamIdleTimeoutMs: null,
    modelFilter: null,
    authConfigured: false,
    instanceId:
      input.instanceId === undefined ? "instance-a" : input.instanceId,
    nodeId: input.nodeId ?? null,
    editable: false,
  };
}

function remoteEndpoint(): ApiEndpointRecord {
  return apiEndpoint({
    id: "remote:ny:remote-a",
    kind: "managed-instance",
    instanceId: "remote-a",
    nodeId: "ny",
  });
}

function health(
  input: {
    status?: InstanceHealthSummary["status"];
    healthOk?: boolean;
    healthStatus?: number | null;
    modelStatus?: string | null;
    processing?: boolean;
    canStart?: boolean;
    logErrors?: string[];
  } = {},
): InstanceHealthSummary {
  const slots = endpoint([{ id: 0, is_processing: input.processing ?? false }]);
  const healthEndpoint = endpoint({ status: "ok" }, input.healthOk ?? true);
  healthEndpoint.status = input.healthStatus ?? healthEndpoint.status;
  return {
    instanceId: "instance-a",
    kind: "llama-server",
    status: input.status ?? "ready",
    reason: "test",
    actions: {
      canStart: input.canStart ?? false,
      canStop: true,
      canRestart: true,
    },
    runtime: {
      instanceId: "instance-a",
      pid: 100,
      status: "running",
      startedAt: "2026-05-30T10:00:00.000Z",
      stoppedAt: null,
      exitCode: null,
      logPath: null,
      rawLogPath: null,
    },
    preflight: {
      instanceId: "instance-a",
      ok: true,
      issues: [],
      checkedAt: "2026-05-30T10:00:00.000Z",
    },
    probe: {
      baseUrl: "http://127.0.0.1:8080",
      health: healthEndpoint,
      models: endpoint({
        data: [
          {
            id: "chat",
            ...(input.modelStatus === null
              ? {}
              : { status: { value: input.modelStatus ?? "loaded" } }),
          },
        ],
      }),
      llama: {
        props: endpoint({}),
        slots,
        modelDiagnostics: {},
      },
    },
    logSummary: {
      instanceId: "instance-a",
      logPath: null,
      listeningUrl: null,
      modelPath: null,
      modelAlias: null,
      contextSize: null,
      gpuLayers: null,
      slots: null,
      ready: true,
      warnings: [],
      errors: input.logErrors ?? [],
      notices: [],
      loadProgress: {
        stage: "ready",
        percent: null,
        message: "ready",
        estimated: false,
      },
      memoryLayout: {
        source: "none",
        sourceDetail: null,
        processIds: [],
        entries: [],
        deviceBytes: 0,
        hostBytes: 0,
        otherBytes: 0,
        totalBytes: 0,
        projectedHostBytes: null,
        projectedHostTotalBytes: null,
      },
      updatedAt: "2026-05-30T10:00:00.000Z",
    },
    configuredLimit: null,
    promptCache: null,
    configDrift: false,
    reasoningTemplateIssue: null,
    swapBytes: null,
    numaPlacement: null,
    checkedAt: "2026-05-30T10:00:00.000Z",
  };
}

test("buildApiProxyRuntimeSnapshot derives model runtime and tracks idle state", () => {
  resetApiProxyRuntimeTrackers();
  const proxyTarget = target();
  const proxyInstance = instance();
  const first = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [proxyTarget],
    endpoints: [apiEndpoint()],
    instances: [proxyInstance],
    healthByInstanceId: new Map([["instance-a", health()]]),
  });

  assert.equal(first.targets[0]?.state, "ready");
  assert.equal(first.targets[0]?.activeRequests, 0);
  assert.equal(first.targets[0]?.availableSlots, 1);
  assert.equal(first.targets[0]?.idleSince, "2026-05-30T10:00:00.000Z");

  const second = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:05.000Z",
    targets: [proxyTarget],
    endpoints: [apiEndpoint()],
    instances: [proxyInstance],
    healthByInstanceId: new Map([["instance-a", health()]]),
  });

  assert.equal(second.targets[0]?.idleSince, "2026-05-30T10:00:00.000Z");

  const busy = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:10.000Z",
    targets: [proxyTarget],
    endpoints: [apiEndpoint()],
    instances: [proxyInstance],
    healthByInstanceId: new Map([["instance-a", health({ processing: true })]]),
  });

  assert.equal(busy.targets[0]?.state, "ready");
  assert.equal(busy.targets[0]?.activeRequests, 1);
  assert.equal(busy.targets[0]?.availableSlots, 0);
  assert.equal(busy.targets[0]?.idleSince, null);
  assert.equal(busy.targets[0]?.lastRequestAt, "2026-05-30T10:00:10.000Z");
});

test("buildApiProxyRuntimeSnapshot pins lastRequestAt while a request stays active", () => {
  resetApiProxyRuntimeTrackers();

  const first = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:10.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([["instance-a", health({ processing: true })]]),
  });

  assert.equal(first.targets[0]?.state, "ready");
  assert.equal(first.targets[0]?.lastRequestAt, "2026-05-30T10:00:10.000Z");

  const later = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:15.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([["instance-a", health({ processing: true })]]),
  });

  assert.equal(later.targets[0]?.state, "ready");
  assert.equal(later.targets[0]?.lastRequestAt, "2026-05-30T10:00:10.000Z");
});

test("buildApiProxyRuntimeSnapshot marks an in-flight lease busy during prefill", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:10.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      ["instance-a", health({ processing: false })],
    ]),
    busyTargetIds: new Set(["target-a"]),
  });

  assert.equal(snapshot.targets[0]?.state, "ready");
  assert.equal(snapshot.targets[0]?.activeRequests, 1);
  assert.equal(snapshot.targets[0]?.availableSlots, 0);
  assert.equal(snapshot.targets[0]?.idleSince, null);
  assert.equal(snapshot.targets[0]?.lastRequestAt, "2026-05-30T10:00:10.000Z");
});

test("buildApiProxyRuntimeSnapshot does not override loading state for an in-flight lease", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:10.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      ["instance-a", health({ modelStatus: "loading" })],
    ]),
    busyTargetIds: new Set(["target-a"]),
  });

  assert.equal(snapshot.targets[0]?.state, "loading");
  assert.equal(snapshot.targets[0]?.availableSlots, 0);
});

test("buildApiProxyRuntimeSnapshot treats listed models without status as idle", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      [
        "instance-a",
        health({
          status: "stale",
          modelStatus: null,
        }),
      ],
    ]),
  });

  assert.equal(snapshot.targets[0]?.state, "ready");
});

test("buildApiProxyRuntimeSnapshot carries saved slot ids for scheduler planning", () => {
  resetApiProxyRuntimeTrackers();
  setApiProxySavedSlotIds("target-a", [0, 2]);

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([["instance-a", health()]]),
  });

  assert.deepEqual(snapshot.targets[0]?.savedSlotIds, [0, 2]);
});

test("buildApiProxyRuntimeSnapshot uses persisted saved slot ids", () => {
  resetApiProxyRuntimeTrackers();
  const metadata: ApiProxyRuntimeMetadataRecord = {
    targetId: "target-a",
    savedSlotIds: [3],
    updatedAt: "2026-05-30T09:59:01.000Z",
  };

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([["instance-a", health()]]),
    metadataByTargetId: new Map([["target-a", metadata]]),
  });

  assert.deepEqual(snapshot.targets[0]?.savedSlotIds, [3]);
});

test("buildApiProxyRuntimeSnapshot derives a remote target from its node health", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ endpointId: "remote:ny:remote-a", model: null })],
    endpoints: [remoteEndpoint()],
    instances: [],
    healthByInstanceId: new Map(),
    remoteManagedTargetIds: new Set(["target-a"]),
    remoteHealthByTargetId: new Map([
      [
        "target-a",
        health({
          status: "error",
          canStart: true,
          logErrors: ["error: unknown argument: --model"],
        }),
      ],
    ]),
  });

  assert.equal(snapshot.targets[0]?.state, "error");
  assert.equal(snapshot.targets[0]?.instanceId, null);
  assert.equal(
    snapshot.targets[0]?.stateDetail,
    "test\nerror: unknown argument: --model",
  );
});

test("buildApiProxyRuntimeSnapshot reports a ready remote target as idle", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ endpointId: "remote:ny:remote-a", model: null })],
    endpoints: [remoteEndpoint()],
    instances: [],
    healthByInstanceId: new Map(),
    remoteManagedTargetIds: new Set(["target-a"]),
    remoteHealthByTargetId: new Map([["target-a", health()]]),
  });

  assert.equal(snapshot.targets[0]?.state, "ready");
  assert.equal(snapshot.targets[0]?.availableSlots, 1);
});

test("buildApiProxyRuntimeSnapshot reports an unreachable remote target as unknown", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ endpointId: "remote:ny:remote-a", model: null })],
    endpoints: [remoteEndpoint()],
    instances: [],
    healthByInstanceId: new Map(),
    remoteManagedTargetIds: new Set(["target-a"]),
    remoteHealthByTargetId: new Map(),
  });

  assert.equal(snapshot.targets[0]?.state, "unknown");
  assert.equal(snapshot.targets[0]?.availableSlots, null);
});

test("buildApiProxyRuntimeSnapshot reports a disabled remote node as error", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ endpointId: "remote:ny:remote-a", model: null })],
    endpoints: [
      apiEndpoint({
        id: "remote:ny:remote-a",
        kind: "managed-instance",
        instanceId: "remote-a",
        nodeId: "ny",
        enabled: false,
      }),
    ],
    instances: [],
    healthByInstanceId: new Map(),
    remoteManagedTargetIds: new Set(["target-a"]),
    remoteHealthByTargetId: new Map(),
  });

  assert.equal(snapshot.targets[0]?.state, "error");
});

test("buildApiProxyRuntimeSnapshot treats external endpoint as external API", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ endpointId: "external-a" })],
    endpoints: [
      apiEndpoint({
        id: "external-a",
        kind: "external-api",
        instanceId: null,
        baseUrl: "http://127.0.0.1:9999/v1",
      }),
    ],
    instances: [],
    healthByInstanceId: new Map(),
  });

  assert.equal(snapshot.targets[0]?.state, "ready");
  assert.equal(snapshot.targets[0]?.kind, "external-api");
  assert.equal(snapshot.targets[0]?.availableSlots, null);
});

test("buildApiProxyRuntimeSnapshot treats startable previous errors as stopped", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ model: null })],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      [
        "instance-a",
        health({
          status: "error",
          canStart: true,
        }),
      ],
    ]),
  });

  assert.equal(snapshot.targets[0]?.state, "stopped");
  assert.equal(snapshot.targets[0]?.availableSlots, 0);
});

test("buildApiProxyRuntimeSnapshot reports failure detail for a failed model", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target()],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      [
        "instance-a",
        health({
          modelStatus: "failed",
          logErrors: ["cuda out of memory"],
        }),
      ],
    ]),
  });

  assert.equal(snapshot.targets[0]?.state, "error");
  assert.equal(
    snapshot.targets[0]?.stateDetail,
    "model chat failed to load\ncuda out of memory",
  );
});

test("a model target is loading while a live process has not listed its models", () => {
  resetApiProxyRuntimeTrackers();
  const stateWithoutModels = (
    status: InstanceHealthSummary["status"],
    canStart = false,
    httpStatus: number | null = 503,
  ) => {
    const summary = health({ status, canStart });
    summary.probe.models = { ...endpoint(null, false), status: httpStatus };
    return buildApiProxyRuntimeSnapshot({
      checkedAt: "2026-05-30T10:00:00.000Z",
      targets: [target()],
      endpoints: [apiEndpoint()],
      instances: [instance()],
      healthByInstanceId: new Map([["instance-a", summary]]),
    }).targets[0]?.state;
  };

  assert.equal(stateWithoutModels("starting"), "loading");
  assert.equal(stateWithoutModels("loading"), "loading");
  assert.equal(stateWithoutModels("degraded"), "loading");
  assert.equal(stateWithoutModels("loading", false, null), "loading");
  assert.equal(stateWithoutModels("ready", false, 429), "loading");
  assert.equal(stateWithoutModels("ready", false, 404), "error");
  assert.equal(stateWithoutModels("degraded", false, 401), "error");
  assert.equal(stateWithoutModels("stopped"), "unknown");
  assert.equal(stateWithoutModels("error", true), "unknown");
});

test("loaded router models without a target inherit the rank of the router's targets", () => {
  const router = { ...instance(), args: { "--models-preset": "models.ini" } };
  const summary = health();
  summary.probe.models = endpoint({
    data: [
      ["chat", "loaded"],
      ["other", "loaded"],
      ["starting", "loading"],
      ["cold", "unloaded"],
    ].map(([id, value]) => ({ id, status: { value } })),
  });
  const unclaimed = (
    targets: ReturnType<typeof target>[],
    source: Instance = router,
  ) =>
    unclaimedRouterModelTargets({
      ownersByInstanceId: targetsByInstanceId(
        targets,
        [source],
        [apiEndpoint()],
      ),
      instances: [source],
      healthByInstanceId: new Map([["instance-a", summary]]),
    });
  const owners = [
    { ...target(), priority: 30 },
    {
      ...target({ id: "second", model: "cold" }),
      priority: 70,
      preemptible: false,
    },
  ];

  assert.deepEqual(
    unclaimed(owners).map(({ model, priority, preemptible }) => ({
      model,
      priority,
      preemptible,
    })),
    ["other", "starting"].map((model) => ({
      model,
      priority: 70,
      preemptible: false,
    })),
  );
  assert.equal(unclaimed([target()])[0]?.preemptible, true);
  assert.deepEqual(unclaimed([...owners, target({ model: null })]), []);
  assert.deepEqual(unclaimed(owners, instance()), []);
});

test("only a router last seen empty may hold a model the proxy has not seen", () => {
  const router = { ...instance(), args: { "--models-preset": "models.ini" } };
  const unavailable = health();
  unavailable.probe.models = endpoint(null, false);

  assert.equal(
    mayHoldUnseenModel(router, health({ modelStatus: "unloaded" })),
    true,
  );
  assert.equal(mayHoldUnseenModel(router, undefined), true);
  assert.equal(mayHoldUnseenModel(router, health()), false);
  assert.equal(mayHoldUnseenModel(router, unavailable), false);
  assert.equal(
    mayHoldUnseenModel(instance(), health({ modelStatus: "unloaded" })),
    false,
  );
});

test("buildApiProxyRuntimeSnapshot reports health reason for a failed process target", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ model: null })],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      [
        "instance-a",
        health({
          status: "error",
          canStart: false,
          logErrors: ["bind: address already in use"],
        }),
      ],
    ]),
  });

  assert.equal(snapshot.targets[0]?.state, "error");
  assert.equal(
    snapshot.targets[0]?.stateDetail,
    "test\nbind: address already in use",
  );
});

test("buildApiProxyRuntimeSnapshot reports resolution error for a disabled endpoint", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target()],
    endpoints: [apiEndpoint({ enabled: false })],
    instances: [instance()],
    healthByInstanceId: new Map([["instance-a", health()]]),
  });

  assert.equal(snapshot.targets[0]?.state, "error");
  assert.equal(
    snapshot.targets[0]?.stateDetail,
    "API endpoint Instance A is disabled",
  );
});

test("buildApiProxyRuntimeSnapshot treats reachable stale process targets as idle", () => {
  resetApiProxyRuntimeTrackers();

  const snapshot = buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ model: null })],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([
      [
        "instance-a",
        health({
          status: "stale",
          healthOk: true,
        }),
      ],
    ]),
  });

  assert.equal(snapshot.targets[0]?.state, "ready");
  assert.equal(snapshot.targets[0]?.idleSince, "2026-05-30T10:00:00.000Z");
});

function availabilitySnapshot(
  overrides: Partial<Parameters<typeof buildApiProxyRuntimeSnapshot>[0]> = {},
) {
  return buildApiProxyRuntimeSnapshot({
    checkedAt: "2026-05-30T10:00:00.000Z",
    targets: [target({ model: null })],
    endpoints: [apiEndpoint()],
    instances: [instance()],
    healthByInstanceId: new Map([["instance-a", health()]]),
    ...overrides,
  });
}

function slotHealth(total: number, active = 0) {
  const summary = health();
  summary.probe.llama!.slots = endpoint(
    Array.from({ length: total }, (_, id) => ({
      id,
      is_processing: id < active,
    })),
  );
  return summary;
}

function pendingRequest(id: string, phase = "generating", modelId = id) {
  return ApiProxyInflightRequestSchema.parse({
    id,
    modelId,
    protocol: "openai",
    stream: true,
    phase,
    waitingMs: 0,
  });
}

function trackedAvailability() {
  let now = 0;
  const registry = new ApiProxyInflightRegistry({ now: () => now });
  return {
    registry,
    at: (value: number) => {
      now = value;
    },
    snapshot: (
      overrides: Partial<
        Parameters<typeof buildApiProxyRuntimeSnapshot>[0]
      > = {},
    ) =>
      availabilitySnapshot({
        checkedAt: new Date(now).toISOString(),
        healthByInstanceId: new Map([["instance-a", slotHealth(4)]]),
        inflightByTargetId: registry.snapshotByTarget(),
        recentSlotActivity: registry.recentSlotActivity(),
        continuationHoldTargetIds: registry.continuationHoldTargetIds(),
        ...overrides,
      }),
  };
}

test("completed generations hold available slots for two seconds without keeping requests active", () => {
  const view = trackedAvailability();
  const request = view.registry.begin({
    modelId: "agent",
    protocol: "openai",
    targetId: "target-a",
  });
  request.dispatched();
  view.at(1000);
  request.end();

  const completed = view.snapshot().targets[0]!;
  assert.equal(completed.availableSlots, 3);
  assert.equal(completed.activeRequests, 0);
  assert.equal(completed.inflight[0]?.phase, "done");
  assert.equal(view.registry.activeCount(), 0);
  view.at(2999);
  assert.equal(view.snapshot().targets[0]?.availableSlots, 3);
  view.at(3000);
  const released = view.snapshot().targets[0]!;
  assert.equal(released.availableSlots, 4);
  assert.equal(released.inflight[0]?.phase, "done");
});

test("successive agent steps share one cooldown slot across target aliases and pinned routes", () => {
  const view = trackedAvailability();
  const targets = [
    target({ model: null }),
    target({ id: "target-b", model: null }),
  ];
  const routes = [
    "target-a",
    "target-b",
    "serve:instance-a",
    "endpoint:instance:instance-a#chat",
  ];
  for (const [index, targetId] of routes.entries()) {
    view.at(index * 1000);
    const request = view.registry.begin({
      modelId: `alias-${index}`,
      protocol: "openai",
      targetId,
    });
    request.dispatched();
    view.at((index + 1) * 1000);
    request.end();
    assert.deepEqual(
      view.snapshot({ targets }).targets.map((item) => item.availableSlots),
      [3, 3],
    );
  }
  view.at(5999);
  assert.equal(view.snapshot({ targets }).targets[0]?.availableSlots, 3);
  view.at(6000);
  assert.equal(view.snapshot({ targets }).targets[0]?.availableSlots, 4);
});

test("concurrent generations release cooldown slots independently", () => {
  const view = trackedAvailability();
  const requests = Array.from({ length: 3 }, (_, index) => {
    view.at(index * 100);
    const request = view.registry.begin({
      modelId: `agent-${index}`,
      protocol: "openai",
      targetId: "target-a",
    });
    request.dispatched();
    return request;
  });
  for (const [index, request] of requests.entries()) {
    view.at((index + 1) * 1000);
    request.end();
    assert.equal(
      view.snapshot().targets[0]?.availableSlots,
      index < 2 ? 1 : 2,
      `${index}`,
    );
  }
  for (const [at, slots] of [
    [3999, 2],
    [4000, 3],
    [4999, 3],
    [5000, 4],
  ] as const) {
    view.at(at);
    assert.equal(view.snapshot().targets[0]?.availableSlots, slots, `${at}ms`);
  }
});

test("current demand takes precedence over cooldown and cancelled queued requests do not extend it", () => {
  const view = trackedAvailability();
  const completed = view.registry.begin({
    modelId: "agent",
    protocol: "openai",
    targetId: "target-a",
  });
  completed.dispatched();
  view.at(1000);
  completed.end();
  const queued = view.registry.begin({
    modelId: "agent",
    protocol: "openai",
    targetId: "target-a",
  });
  assert.equal(view.snapshot().targets[0]?.availableSlots, 3);
  assert.equal(
    view.snapshot({
      healthByInstanceId: new Map([["instance-a", slotHealth(4, 3)]]),
    }).targets[0]?.availableSlots,
    0,
  );
  view.at(2000);
  queued.end(false);
  assert.equal(view.snapshot().targets[0]?.availableSlots, 3);
  view.at(3000);
  assert.equal(view.snapshot().targets[0]?.availableSlots, 4);
});

test("a tool-call response keeps its instance slot held across target aliases until the results arrive", () => {
  const view = trackedAvailability();
  const targets = [
    target({ model: null }),
    target({ id: "target-b", model: null }),
  ];
  const step = view.registry.begin({
    modelId: "agent",
    protocol: "openai",
    targetId: "target-a",
  });
  step.dispatched();
  step.appendToolCall({ index: 0, id: "call_1", name: "bash" });
  view.at(1000);
  step.end(true, 60_000);

  view.at(30_000);
  const held = view.snapshot({ targets }).targets;
  assert.deepEqual(
    held.map((item) => [item.availableSlots, item.heldSlots, item.slotPool]),
    [
      [3, 1, "instance:instance-a"],
      [3, 1, "instance:instance-a"],
    ],
  );

  const next = view.registry.begin({
    modelId: "agent",
    protocol: "openai",
    targetId: "target-b",
  });
  next.continueToolCalls(["call_1"]);
  const continued = view.snapshot({ targets }).targets[0]!;
  assert.equal(continued.availableSlots, 3);
  assert.equal(continued.heldSlots, 0);

  next.dispatched();
  view.at(31_000);
  next.end(true, 60_000);
  view.at(33_000);
  assert.equal(view.snapshot({ targets }).targets[0]?.availableSlots, 4);
});

test("unknown capacity reports neither held slots nor a pool", () => {
  const view = trackedAvailability();
  const unknown = view.snapshot({
    healthByInstanceId: new Map(),
  }).targets[0]!;
  assert.equal(unknown.availableSlots, null);
  assert.equal(unknown.heldSlots, null);
  assert.equal(unknown.slotPool, null);
});

test("available slots account for sibling targets, model aliases, queues, and completed requests", () => {
  const snapshot = availabilitySnapshot({
    targets: [target({ model: null }), target({ id: "target-b", model: null })],
    healthByInstanceId: new Map([["instance-a", slotHealth(4, 1)]]),
    inflightByTargetId: new Map([
      ["target-a", [pendingRequest("a", "generating", "interactive")]],
      [
        "target-b",
        [
          pendingRequest("a", "generating", "interactive"),
          pendingRequest("b", "prefilling", "other-alias"),
          pendingRequest("c", "queued"),
          pendingRequest("d", "done"),
          pendingRequest("e", "failed"),
        ],
      ],
    ]),
  });
  assert.deepEqual(
    snapshot.targets.map((item) => item.availableSlots),
    [1, 1],
  );
});

test("available slots include upstream traffic and never double count observed proxy requests", () => {
  const observed = new Map([["instance-a", slotHealth(4, 3)]]);
  const snapshot = availabilitySnapshot({
    healthByInstanceId: observed,
    inflightByTargetId: new Map([["target-a", [pendingRequest("a")]]]),
  });
  assert.equal(snapshot.targets[0]?.availableSlots, 1);
  const queued = availabilitySnapshot({
    healthByInstanceId: observed,
    inflightByTargetId: new Map([
      [
        "target-a",
        [
          pendingRequest("a"),
          pendingRequest("b", "queued"),
          pendingRequest("c", "queued"),
        ],
      ],
    ]),
  });
  assert.equal(queued.targets[0]?.availableSlots, 0);
});

test("available slots include pinned and endpoint-routed traffic on the same instance", () => {
  const snapshot = availabilitySnapshot({
    healthByInstanceId: new Map([["instance-a", slotHealth(4)]]),
    inflightByTargetId: new Map([
      ["serve:instance-a", [pendingRequest("pinned")]],
      ["endpoint:instance:instance-a#chat", [pendingRequest("endpoint")]],
      ["serve:other-instance", [pendingRequest("unrelated")]],
    ]),
  });
  assert.equal(snapshot.targets[0]?.availableSlots, 2);
});

test("available slots use measured llama capacity before configured arguments", () => {
  const proxyInstance = instance();
  proxyInstance.args = { "--parallel": 8 };
  const summary = slotHealth(4, 1);
  summary.configDrift = true;
  summary.logSummary.slots = 16;
  const snapshot = availabilitySnapshot({
    instances: [proxyInstance],
    healthByInstanceId: new Map([["instance-a", summary]]),
  });
  assert.equal(snapshot.targets[0]?.availableSlots, 3);
});

test("available slots fall back to props, log capacity, or an explicit engine limit", () => {
  for (const source of ["props", "logs", "args"] as const) {
    const summary = health();
    summary.probe.llama!.slots = endpoint(null, false);
    const proxyInstance = instance();
    if (source === "props")
      summary.probe.llama!.props = endpoint({ total_slots: 4 });
    if (source === "logs") summary.logSummary.slots = 4;
    if (source === "args") proxyInstance.args = { "--parallel": 4 };
    const snapshot = availabilitySnapshot({
      instances: [proxyInstance],
      healthByInstanceId: new Map([["instance-a", summary]]),
      inflightByTargetId: new Map([["target-a", [pendingRequest("a")]]]),
    });
    assert.equal(snapshot.targets[0]?.availableSlots, 3, source);
  }
});

test("available slots support explicit Python engine limits and leave unknown or changed limits unknown", () => {
  for (const kind of ["vllm", "sglang", "ktransformers"] as const) {
    const flag = kind === "vllm" ? "--max-num-seqs" : "--max-running-requests";
    for (const mode of ["explicit", "missing", "auto", "drift"] as const) {
      const proxyInstance = instance();
      proxyInstance.kind = kind;
      proxyInstance.args =
        mode === "missing" ? {} : { [flag]: mode === "auto" ? 0 : 4 };
      const summary = health();
      summary.probe.llama = null;
      summary.configDrift = mode === "drift";
      const snapshot = availabilitySnapshot({
        instances: [proxyInstance],
        healthByInstanceId: new Map([["instance-a", summary]]),
        inflightByTargetId: new Map([
          ["target-a", [pendingRequest("a"), pendingRequest("b", "queued")]],
        ]),
      });
      assert.equal(
        snapshot.targets[0]?.availableSlots,
        mode === "explicit" ? 2 : null,
        `${kind}: ${mode}`,
      );
    }
  }
});

test("remote Python engine slots use the serialized health limit across aliases and queued demand", () => {
  const summary = health();
  summary.probe.llama = null;
  summary.configuredLimit = 4;
  const remoteHealth = InstanceHealthSummarySchema.parse(
    JSON.parse(JSON.stringify(summary)),
  );
  const input = {
    targets: [
      target({ id: "remote-1", endpointId: "remote:ny:remote-a" }),
      target({ id: "remote-2", endpointId: "remote:ny:remote-a", model: null }),
    ],
    endpoints: [remoteEndpoint()],
    instances: [],
    healthByInstanceId: new Map<string, InstanceHealthSummary>(),
    remoteManagedTargetIds: new Set(["remote-1", "remote-2"]),
    remoteHealthByTargetId: new Map([
      ["remote-1", remoteHealth],
      ["remote-2", remoteHealth],
    ]),
    inflightByTargetId: new Map([
      ["remote-1", [pendingRequest("active")]],
      ["remote-2", [pendingRequest("queued", "queued")]],
    ]),
    continuationHoldTargetIds: ["remote-2"],
  };
  const snapshot = availabilitySnapshot(input);
  assert.deepEqual(
    snapshot.targets.map((item) => [
      item.availableSlots,
      item.heldSlots,
      item.slotPool,
    ]),
    [
      [1, 1, "remote:ny:remote-a"],
      [1, 1, "remote:ny:remote-a"],
    ],
  );
  const full = availabilitySnapshot({
    ...input,
    continuationHoldTargetIds: ["remote-1", "remote-2", "remote-2"],
  });
  assert.deepEqual(
    full.targets.map((item) => item.availableSlots),
    [0, 0],
  );
});

test("remote configured capacity follows the owner and stays unknown for old peers, unset limits and routers", () => {
  for (const mode of [
    "old-peer",
    "unset",
    "drift",
    "pinned-drift",
    "router",
  ] as const) {
    const summary = health();
    summary.configuredLimit = 4;
    if (mode === "router") {
      summary.probe.llama!.slots = endpoint(null, false);
      summary.probe.llama!.props = endpoint({ role: "router" });
    } else {
      summary.probe.llama = null;
    }
    const remoteHealth = InstanceHealthSummarySchema.parse(
      JSON.parse(
        JSON.stringify({
          ...summary,
          configuredLimit:
            mode === "old-peer"
              ? undefined
              : mode === "unset" || mode === "drift"
                ? null
                : 4,
          configDrift: mode === "drift" || mode === "pinned-drift",
        }),
      ),
    );
    if (mode === "old-peer") assert.equal(remoteHealth.configuredLimit, null);
    const snapshot = availabilitySnapshot({
      targets: [target({ endpointId: "remote:ny:remote-a" })],
      endpoints: [remoteEndpoint()],
      instances: [],
      healthByInstanceId: new Map(),
      remoteManagedTargetIds: new Set(["target-a"]),
      remoteHealthByTargetId: new Map([["target-a", remoteHealth]]),
    });
    assert.equal(
      snapshot.targets[0]?.availableSlots,
      mode === "pinned-drift" ? 4 : null,
      mode,
    );
  }
});

test("a remote configured server reports process readiness like a local one", () => {
  const state = (
    change: Partial<InstanceHealthSummary>,
    model: string | null = "unlisted",
  ) => {
    const summary = { ...health(), ...change };
    summary.probe.llama = null;
    summary.probe.models = endpoint({ data: [{ id: "listed" }] });
    const remoteHealth = InstanceHealthSummarySchema.parse(
      JSON.parse(JSON.stringify(summary)),
    );
    return availabilitySnapshot({
      targets: [target({ endpointId: "remote:ny:remote-a", model })],
      endpoints: [remoteEndpoint()],
      instances: [],
      healthByInstanceId: new Map(),
      remoteManagedTargetIds: new Set(["target-a"]),
      remoteHealthByTargetId: new Map([["target-a", remoteHealth]]),
    }).targets[0]?.state;
  };
  assert.equal(state({ kind: "openai-server" }), "ready");
  assert.equal(
    state({ kind: "openai-server", status: "stopping" }, null),
    "loading",
  );
  assert.equal(state({ kind: "vllm" }), "unknown");
  assert.equal(state({ kind: null }), "unknown");
  assert.equal(
    InstanceHealthSummarySchema.parse({ ...health(), kind: "future-engine" })
      .kind,
    null,
  );
});

test("remote llama capacity probes and logs take precedence over the configured health limit", () => {
  for (const source of ["slots", "props", "logs"] as const) {
    const summary = slotHealth(4, 1);
    summary.configuredLimit = 16;
    if (source !== "slots") summary.probe.llama!.slots = endpoint(null, false);
    if (source === "props")
      summary.probe.llama!.props = endpoint({ total_slots: 4 });
    if (source === "logs") summary.logSummary.slots = 4;
    const snapshot = availabilitySnapshot({
      targets: [target({ endpointId: "remote:ny:remote-a", model: null })],
      endpoints: [remoteEndpoint()],
      instances: [],
      healthByInstanceId: new Map(),
      remoteManagedTargetIds: new Set(["target-a"]),
      remoteHealthByTargetId: new Map([["target-a", summary]]),
      inflightByTargetId: new Map([["target-a", [pendingRequest("a")]]]),
    });
    assert.equal(snapshot.targets[0]?.availableSlots, 3, source);
  }
});

test("available slots do not treat malformed or absent probes as an idle server", () => {
  for (const body of [
    null,
    [],
    {},
    [{ id: 0 }],
    [null],
    [{ is_processing: "false" }],
  ]) {
    const summary = health();
    summary.probe.llama!.slots = endpoint(body);
    const snapshot = availabilitySnapshot({
      healthByInstanceId: new Map([["instance-a", summary]]),
    });
    assert.equal(snapshot.targets[0]?.availableSlots, null);
  }
});

test("sleeping models have no immediately available slots", () => {
  const summary = slotHealth(4);
  summary.probe.llama!.props = endpoint({ total_slots: 4, is_sleeping: true });
  const snapshot = availabilitySnapshot({
    healthByInstanceId: new Map([["instance-a", summary]]),
  });
  assert.equal(snapshot.targets[0]?.availableSlots, 0);
});

test("available slots use model-scoped llama probes", () => {
  const summary = slotHealth(8);
  summary.probe.llama!.modelDiagnostics.chat = {
    id: "chat",
    props: endpoint({}),
    slots: slotHealth(4, 3).probe.llama!.slots,
    metrics: endpoint(null, false),
    loraAdapters: endpoint(null, false),
  };
  const snapshot = availabilitySnapshot({
    targets: [target()],
    healthByInstanceId: new Map([["instance-a", summary]]),
  });
  assert.equal(snapshot.targets[0]?.availableSlots, 1);
});

test("router-wide arguments and log slots do not invent per-model capacity", () => {
  const proxyInstance = instance();
  proxyInstance.args = {
    "--models-preset": "/tmp/models.ini",
    "--parallel": 8,
  };
  const summary = health();
  summary.probe.llama!.slots = endpoint(null, false);
  summary.probe.llama!.props = endpoint({ role: "router" });
  summary.logSummary.slots = 8;
  for (const model of [null, "chat"]) {
    const snapshot = availabilitySnapshot({
      targets: [target({ model })],
      instances: [proxyInstance],
      healthByInstanceId: new Map([["instance-a", summary]]),
    });
    assert.equal(snapshot.targets[0]?.availableSlots, null);
  }
});

test("router models draw from their own slot pools while unknown-model demand counts against each", () => {
  const proxyInstance = instance();
  proxyInstance.args = { "--models-preset": "/tmp/models.ini" };
  const summary = health();
  summary.probe.llama!.props = endpoint({ role: "router" });
  summary.probe.models = endpoint({
    data: ["chat", "code"].map((id) => ({ id, status: { value: "loaded" } })),
  });
  for (const id of ["chat", "code"]) {
    summary.probe.llama!.modelDiagnostics[id] = {
      id,
      props: endpoint({}),
      slots: slotHealth(4).probe.llama!.slots,
      metrics: endpoint(null, false),
      loraAdapters: endpoint(null, false),
    };
  }
  const snapshot = availabilitySnapshot({
    targets: [
      target({ id: "chat-a", model: "chat" }),
      target({ id: "code", model: "code" }),
      target({ id: "chat-b", model: "chat" }),
    ],
    instances: [proxyInstance],
    healthByInstanceId: new Map([["instance-a", summary]]),
    inflightByTargetId: new Map([
      ["chat-a", [pendingRequest("chat-turn")]],
      ["serve:instance-a", [pendingRequest("pinned")]],
    ]),
  });
  assert.deepEqual(
    snapshot.targets.map((item) => [item.availableSlots, item.slotPool]),
    [
      [2, "instance:instance-a#chat"],
      [3, "instance:instance-a#code"],
      [2, "instance:instance-a#chat"],
    ],
  );
});

test("remote target aliases share slots without mixing other nodes or local instances", () => {
  const local = instance("remote-a");
  const snapshot = availabilitySnapshot({
    targets: [
      target({ id: "remote-1", endpointId: "remote:ny:remote-a", model: null }),
      target({ id: "remote-2", endpointId: "remote:ny:remote-a", model: null }),
      target({
        id: "other-node",
        endpointId: "remote:la:remote-a",
        model: null,
      }),
      target({ id: "local", endpointId: "instance:remote-a", model: null }),
    ],
    endpoints: [
      remoteEndpoint(),
      apiEndpoint({
        id: "remote:la:remote-a",
        nodeId: "la",
        instanceId: "remote-a",
      }),
      apiEndpoint({ id: "instance:remote-a", instanceId: "remote-a" }),
    ],
    instances: [local],
    healthByInstanceId: new Map([["remote-a", slotHealth(4)]]),
    remoteManagedTargetIds: new Set(["remote-1", "remote-2", "other-node"]),
    remoteHealthByTargetId: new Map([
      ["remote-1", slotHealth(4)],
      ["remote-2", slotHealth(4)],
      ["other-node", slotHealth(4)],
    ]),
    inflightByTargetId: new Map([
      ["remote-1", [pendingRequest("a")]],
      ["remote-2", [pendingRequest("b")]],
      ["other-node", [pendingRequest("c")]],
      ["serve:remote-a", [pendingRequest("d")]],
    ]),
  });
  assert.deepEqual(
    snapshot.targets.map((item) => item.availableSlots),
    [2, 2, 3, 3],
  );
});
