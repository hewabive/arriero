import {
  InstanceCreateSchema,
  instanceEndpointId,
  type InstanceMemoryDraw,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { config } from "../config.js";
import {
  createInstance,
  getInstance,
  updateInstance,
} from "../instances/repository.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { startManagedInstance } from "../process/managed-lifecycle.js";
import { supervisor } from "../process/supervisor.js";
import {
  RESOURCES_FILE,
  resetResourcePoolsCache,
} from "../resources/repository.js";
import { registerConfigRoutes } from "../routes/config.routes.js";
import { unusedPort } from "../test/unused-port.js";
import { activeIntervalPasses } from "../utils/interval-loop.js";
import { executeApiProxyModelSubRequest } from "./fusion.js";
import {
  getApiProxyPlanPreview,
  startApiProxyIdleMaintenanceLoop,
} from "./idle-maintenance.js";
import { apiProxyInflight } from "./inflight.js";
import { registerOpenAiProxyRoutes } from "./protocol-routes.js";
import {
  createApiProxyQuickRoute,
  updateApiProxyTarget,
} from "./repository.js";
import { apiProxyReservationScope } from "./run-reservation.js";
import { getCachedApiProxyRuntimeSnapshot } from "./runtime-snapshot.js";

const script = `
import { createServer } from "node:http";
import { appendFileSync, existsSync } from "node:fs";
const name = process.argv[2];
const mark = (event) => appendFileSync("events.log", name + " " + event + "\\n");
mark("start");
createServer((req, res) => {
  req.resume();
  if (req.url === "/health" && existsSync(name + ".hang")) return;
  if (req.url === "/health" && existsSync(name + ".loading")) {
    res.writeHead(503);
    return res.end("{}");
  }
  if (req.url !== "/v1/chat/completions") return res.end("{}");
  res.setHeader("content-type", "text/event-stream");
  res.end('data: {"choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":"stop"}]}\\n\\ndata: [DONE]\\n\\n');
}).listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1");
process.on("SIGTERM", () => setTimeout(() => { mark("exit"); process.exit(0); }, 700));
`;

const app = new Hono();
registerOpenAiProxyRoutes(app, "/v1");
registerConfigRoutes(app);
let binaryPathRefId = "";

before(async () => {
  writeFileSync(join(config.dataDir, "neighbor.mjs"), script);
  writeFileSync(
    join(config.enginesDir, "patient.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "patient",
      name: "Patient",
      health: { timeoutMs: 60_000 },
    }),
  );
  const reload = await app.request("/api/config/reload", { method: "POST" });
  assert.equal(reload.status, 200);
  writeFileSync(
    RESOURCES_FILE,
    JSON.stringify([
      {
        id: "host",
        name: "Host",
        kind: "host",
        capacityBytes: 100,
        reservedBytes: 0,
        autoCapacity: false,
        deviceRef: null,
      },
    ]),
  );
  resetResourcePoolsCache();
  binaryPathRefId = createPathCatalogEntry({
    kind: "binary",
    name: "node",
    path: process.execPath,
    engineKind: "openai-server",
  }).id;
});

afterEach(async () => {
  await supervisor.shutdownAll(3000);
});

async function seed(name: string, memory: InstanceMemoryDraw[]) {
  const port = await unusedPort();
  const instance = createInstance(
    InstanceCreateSchema.parse({
      name,
      kind: "openai-server",
      binaryPathRefId,
      cwd: config.dataDir,
      engineConfig: { type: "openai-server", definitionId: "patient" },
      positionalArgs: ["neighbor.mjs", name],
      args: { "--port": port },
      memory,
    }),
  );
  const { target, model } = createApiProxyQuickRoute({
    targetName: name,
    modelId: name,
    model: null,
    endpointId: instanceEndpointId(name),
  });
  return { instance, target, model, port };
}

async function start({ instance, port }: Awaited<ReturnType<typeof seed>>) {
  await startManagedInstance(instance);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const ready = await fetch(`http://127.0.0.1:${port}/health`).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) return;
    await pause(30);
  }
  assert.fail(`${instance.name} did not become ready`);
}

const draw = [{ poolId: "host", bytes: 70 }];

test(
  "a request waits for an idle-stopped neighbor to exit before its server starts",
  { timeout: 30_000 },
  async (t) => {
    const idle = await seed("idle-first", draw);
    await seed("idle-next", draw);
    updateApiProxyTarget(idle.target.id, { idleUnloadMs: 1000 });
    await start(idle);
    t.after(startApiProxyIdleMaintenanceLoop({ intervalMs: 50 }));
    for (
      let attempt = 0;
      attempt < 400 && getInstance("idle-first")?.status !== "stopping";
      attempt += 1
    ) {
      await pause(20);
    }
    assert.equal(getInstance("idle-first")?.status, "stopping");
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "idle-next",
        stream: true,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    assert.equal(response.status, 200, await response.text());
    const events = readFileSync(join(config.dataDir, "events.log"), "utf8");
    assert.deepEqual(events.trim().split("\n"), [
      "idle-first start",
      "idle-first exit",
      "idle-next start",
    ]);
  },
);

for (const forExecution of [false, true]) {
  test(
    `a neighbor with a hanging health endpoint does not hold up ${forExecution ? "a swap" : "planning"}`,
    { timeout: 30_000 },
    async () => {
      const suffix = forExecution ? "-swap" : "";
      const hanging = await seed("hanging" + suffix, draw);
      const cold = await seed("cold" + suffix, [{ poolId: "host", bytes: 10 }]);
      updateApiProxyTarget(hanging.target.id, { model: "named" });
      await start(hanging);
      const preview = () =>
        getApiProxyPlanPreview({
          mode: "request",
          requestedTargetId: cold.target.id,
          forExecution,
        });
      await preview();
      writeFileSync(join(config.dataDir, hanging.instance.name + ".hang"), "");
      const result = await Promise.race([
        preview(),
        pause(10_000, null, { ref: false }),
      ]);
      assert.ok(result, "planning waited for the hanging neighbor");
      assert.equal(result.plan.actions[0]?.type, "start-instance");
      const neighbor = result.runtime.targets.find(
        (target) => target.targetId === hanging.target.id,
      );
      assert.equal(neighbor?.state, "ready");
    },
  );
}

test(
  "a running neighbor still occupies memory when its health stops reporting ready",
  { timeout: 30_000 },
  async () => {
    const resident = await seed("resident", draw);
    const next = await seed("replacement", draw);
    await start(resident);
    const preview = () =>
      getApiProxyPlanPreview({
        mode: "request",
        requestedTargetId: next.target.id,
        forExecution: true,
      });
    assert.equal((await preview()).plan.actions[0]?.type, "stop-instance");
    writeFileSync(join(config.dataDir, "resident.loading"), "");
    const blocked = await preview();
    assert.equal(blocked.plan.ok, false);
    assert.match(blocked.plan.blockingReason ?? "", /does not fit/);
    supervisor.stop(resident.instance.name, "operator");
    assert.ok(await supervisor.waitForExit(resident.instance.name, 5000));
    assert.equal((await preview()).plan.actions[0]?.type, "start-instance");
  },
);

test(
  "a reservation covers neighbors by the memory they were launched with",
  { timeout: 30_000 },
  async () => {
    const subject = await seed("subject", draw);
    const edited = await seed("edited", [{ poolId: "host", bytes: 10 }]);
    await start(edited);
    updateInstance("edited", { memory: [] });
    assert.deepEqual(
      apiProxyReservationScope(subject.instance.name).instanceNames.filter(
        (name) => name === "edited" || name === "subject",
      ),
      ["edited", "subject"],
    );
    supervisor.stop("edited", "operator");
    assert.ok(await supervisor.waitForExit("edited", 5000));
    assert.equal(
      apiProxyReservationScope("subject").instanceNames.includes("edited"),
      false,
    );
  },
);

test(
  "idle maintenance keeps an instance that serves another target or a fusion branch",
  { timeout: 30_000 },
  async () => {
    const served = await seed("served", []);
    const alias = createApiProxyQuickRoute({
      targetName: "served-alias",
      modelId: "served-alias",
      model: null,
      endpointId: instanceEndpointId("served"),
    });
    updateApiProxyTarget(alias.target.id, { idleUnloadMs: 1000 });
    await start(served);
    const idlePass = async () => {
      const stop = startApiProxyIdleMaintenanceLoop({
        intervalMs: 50,
        onError: (error) => assert.fail(String(error)),
      });
      await pause(1000);
      stop();
      while (activeIntervalPasses() > 0) await pause(20);
    };
    const planned = async () =>
      (await getApiProxyPlanPreview({ mode: "idle" })).plan.actions.some(
        (action) => action.type === "stop-instance",
      );
    for (let attempt = 0; attempt < 200 && !(await planned()); attempt += 1) {
      await pause(50);
    }

    const request = apiProxyInflight.begin({
      modelId: "served",
      protocol: "openai",
      targetId: served.target.id,
    });
    assert.ok(await planned());
    await idlePass();
    assert.equal(getInstance("served")?.status, "running");
    request.end(true);

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const branch = executeApiProxyModelSubRequest({
      targetId: served.target.id,
      model: served.model,
      operation: {
        protocol: "openai",
        endpoint: "chat.completions",
        routePath: "/v1/chat/completions",
        transport: "http-json",
      },
      body: { model: "served", messages: [{ role: "user", content: "hi" }] },
      fetchImpl: async (url, init) => {
        await held;
        return fetch(url, init);
      },
    });
    assert.ok(await planned());
    await idlePass();
    assert.equal(getInstance("served")?.status, "running");
    const releasedAt = new Date().toISOString();
    release();
    assert.equal((await branch).ok, true);
    const { runtime } = await getApiProxyPlanPreview({ mode: "idle" });
    const used = runtime.targets.find(
      (item) => item.targetId === served.target.id,
    );
    assert.ok(used?.idleSince && used.idleSince >= releasedAt);

    await idlePass();
    assert.equal(getInstance("served")?.status, "exited");
  },
);

test("a launched server has its log in place before its health is first read", async () => {
  const { instance } = await seed("logged", []);
  const { logPath } = await supervisor.start(instance, []);
  assert.ok(logPath && existsSync(logPath));
});
