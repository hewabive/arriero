import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { config } from "../config.js";
import { createInstance, getInstance } from "../instances/repository.js";
import { requestLlamaModelAction } from "../llama/probe.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { supervisor } from "../process/supervisor.js";
import {
  RESOURCES_FILE,
  resetResourcePoolsCache,
} from "../resources/repository.js";
import { registerProxyRoutes } from "../routes/proxy.routes.js";
import { until } from "../test/until.js";
import { unusedPort } from "../test/unused-port.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { getApiProxyPlanPreview } from "./idle-maintenance.js";
import { apiProxyInflight } from "./inflight.js";
import { registerOpenAiProxyRoutes } from "./protocol-routes.js";
import { createApiProxyQuickRoute } from "./repository.js";
import { serveTargetId } from "./serve-target-id.js";
import { listApiProxyTraces } from "./traces-repository.js";

const router = `
import { createServer } from "node:http";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
if (!process.argv.includes("--port")) process.exit(0);
const loaded = { small: false, large: false };
const active = { small: 0, large: 0 };
const log = (...words) =>
  appendFileSync("events", [process.env.ROUTER_NAME, ...words].join(" ") + "\\n");
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://router");
  let text = "";
  for await (const chunk of req) text += chunk;
  const body = text ? JSON.parse(text) : {};
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/health") return res.end('{"status":"ok"}');
  if (url.pathname === "/props") return res.end('{"role":"router"}');
  if (url.pathname === "/slots") {
    const busy = active[url.searchParams.get("model")] > 0;
    return res.end(JSON.stringify([{ id: 0, is_processing: busy }]));
  }
  if (url.pathname === "/v1/models") {
    if (existsSync(process.env.ROUTER_NAME + ".unavailable")) {
      log("unavailable");
      res.statusCode = 503;
      return res.end("{}");
    }
    while (existsSync(process.env.ROUTER_NAME + ".hang")) await pause(10);
    if (loaded.large) await pause(Number(process.env.MODELS_DELAY_MS));
    const data = Object.entries(loaded).map(([id, ready]) => ({
      id,
      status: { value: ready ? "loaded" : "unloaded" },
    }));
    return res.end(JSON.stringify({ data }));
  }
  if (url.pathname.startsWith("/models/")) {
    loaded[body.model] = url.pathname === "/models/load";
    log(url.pathname.slice("/models/".length), body.model);
    return res.end('{"success":true}');
  }
  if (url.pathname !== "/v1/chat/completions") {
    res.statusCode = 404;
    return res.end("{}");
  }
  res.setHeader("content-type", "text/event-stream");
  const content = loaded[body.model] ? "answered" : "not loaded";
  res.write("data: "+JSON.stringify({choices:[{index:0,delta:{content},finish_reason:null}]})+"\\n\\n");
  log("chat", body.model);
  active[body.model]++;
  const held = body.messages[0].content === "hold";
  while (held && !existsSync("release") && !res.destroyed) await pause(10);
  active[body.model]--;
  res.end("data: [DONE]\\n\\n");
});
setTimeout(
  () => server.listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1"),
  Number(process.env.LISTEN_DELAY_MS),
);
`;

test("managed router targets", { timeout: 60000 }, async (t) => {
  const cwd = config.dataDir;
  t.after(() => supervisor.shutdownAll());
  const binary = join(cwd, "router.mjs");
  writeFileSync(binary, "#!" + process.execPath + "\n" + router, {
    mode: 0o755,
  });
  const preset = join(cwd, "router.ini");
  writeFileSync(preset, "[small]\n[large]\n");
  const binaryPathRefId = createPathCatalogEntry({
    name: "synthetic router",
    kind: "binary",
    path: binary,
  }).id;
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
  async function seedRouter(
    name: string,
    { listenDelayMs = 0, modelsDelayMs = 0, bytes = 0 } = {},
  ) {
    createInstance(
      InstanceCreateSchema.parse({
        name,
        kind: "llama-server",
        binaryPathRefId,
        cwd,
        env: {
          LISTEN_DELAY_MS: String(listenDelayMs),
          MODELS_DELAY_MS: String(modelsDelayMs),
          ROUTER_NAME: name,
        },
        args: {
          "--host": "127.0.0.1",
          "--port": await unusedPort(),
          "--models-preset": preset,
        },
        memory: bytes ? [{ poolId: "host", bytes }] : [],
      }),
    );
    return createApiProxyQuickRoute({
      targetName: name,
      modelId: name,
      model: "small",
      endpointId: instanceEndpointId(name),
    }).target;
  }
  const app = new Hono();
  registerOpenAiProxyRoutes(app, "/v1");
  registerProxyRoutes(app);
  const chat = async (model: string, signal = AbortSignal.timeout(15000)) =>
    app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        model,
        stream: true,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
  const delegated = async (instanceId: string, model: string) =>
    app.request("/api/proxy/serve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        instanceId,
        model,
        protocol: "openai",
        endpoint: "chat.completions",
        stream: true,
        body: {
          model,
          stream: true,
          messages: [{ role: "user", content: "hold" }],
        },
      }),
    });

  await t.test(
    "a request waits for a router that is slow to start listening",
    async () => {
      await seedRouter("slow-router", { listenDelayMs: 1200 });
      const response = await chat("slow-router");
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.match(body, /answered/);
    },
  );

  await t.test(
    "a router model without a local target keeps its memory until it is unloaded",
    async (t) => {
      await seedRouter("shared-router", { bytes: 90 });
      await seedRouter("peer", { bytes: 90 });
      const release = () => writeFileSync(join(cwd, "release"), "");
      t.after(release);
      const events = join(cwd, "events");
      writeFileSync(events, "");
      const stream = delegated("shared-router", "large").then((r) => r.text());
      await until(() => readFileSync(events, "utf8").includes("chat large"));
      const swap = chat("peer");
      await until(
        () => computeDomainCoordinator.waitingRequestIds().size === 1,
      );
      await pause(1200);
      assert.deepEqual(
        [...computeDomainCoordinator.busyTargetIds()],
        [serveTargetId("shared-router")],
      );
      assert.equal(getInstance("peer")?.pid, null);
      release();
      assert.match(await stream, /answered[\s\S]*\[DONE\]/);
      const response = await swap;
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.match(body, /answered/);
      assert.deepEqual(readFileSync(events, "utf8").trim().split("\n"), [
        "shared-router load large",
        "shared-router chat large",
        "shared-router unload large",
        "peer load small",
        "peer chat small",
      ]);
      const trace = listApiProxyTraces({ modelId: "peer" })[0];
      assert.deepEqual(
        trace?.schedulerActions.find(({ type }) => type === "unload-model")
          ?.model,
        "large",
      );
    },
  );

  await t.test(
    "a slow router must confirm its cached empty state before a swap",
    async () => {
      await supervisor.shutdownAll();
      const source = await seedRouter("source", {
        bytes: 90,
        modelsDelayMs: 900,
      });
      await seedRouter("destination", { bytes: 90 });
      assert.match(await (await chat("destination")).text(), /answered/);
      assert.match(await (await chat("source")).text(), /answered/);
      const instance = getInstance("source");
      assert.ok(instance);
      const unloaded = await requestLlamaModelAction(
        instance,
        "unload",
        "small",
      );
      assert.ok(unloaded.response.ok);
      const preview = await getApiProxyPlanPreview({
        mode: "request",
        requestedTargetId: source.id,
      });
      assert.equal(
        preview.runtime.targets.find((t) => t.targetId === source.id)?.state,
        "unloaded",
      );
      const events = join(cwd, "events");
      writeFileSync(events, "");
      const direct = await requestLlamaModelAction(instance, "load", "large");
      assert.ok(direct.response.ok);
      const response = await chat("destination");
      assert.match(await response.text(), /answered/);
      assert.deepEqual(readFileSync(events, "utf8").trim().split("\n"), [
        "source load large",
        "source unload large",
        "destination load small",
        "destination chat small",
      ]);
    },
  );

  await t.test(
    "a busy router that already holds a model does not delay a swap beside it",
    async (t) => {
      await supervisor.shutdownAll();
      const busy = await seedRouter("busy-router", { bytes: 60 });
      const beside = await seedRouter("beside", { bytes: 10 });
      assert.match(await (await chat("busy-router")).text(), /answered/);
      const swapPreview = () =>
        getApiProxyPlanPreview({
          mode: "request",
          requestedTargetId: beside.id,
          forExecution: true,
        });
      await swapPreview();
      const hang = join(cwd, "busy-router.hang");
      t.after(() => rmSync(hang, { force: true }));
      writeFileSync(hang, "");
      const { plan, runtime } = await swapPreview();
      assert.equal(plan.actions[0]?.type, "start-instance");
      assert.equal(
        runtime.targets.find((item) => item.targetId === busy.id)?.state,
        "ready",
        "the last known state must be used",
      );
    },
  );

  await t.test(
    "a request canceled behind another swap leaves without waiting for it",
    async () => {
      await supervisor.shutdownAll();
      const loading = await seedRouter("loading", {
        bytes: 20,
        listenDelayMs: 3000,
      });
      const waiting = await seedRouter("waiting", { bytes: 20 });
      const events = join(cwd, "events");
      writeFileSync(events, "");
      const first = chat("loading").then((response) => response.text());
      const busy = () => computeDomainCoordinator.busyTargetIds();
      await until(() => Boolean(getInstance("loading")?.pid));
      const canceled = chat("waiting");
      await until(() => busy().has(waiting.id));
      const entry = apiProxyInflight.snapshotByModel().get("waiting")?.[0];
      assert.ok(entry);
      await apiProxyInflight.requestControl(entry.id, "cancel");
      assert.equal((await canceled).status, 499);
      assert.deepEqual([...busy()], [loading.id]);
      assert.equal(readFileSync(events, "utf8"), "");
      assert.match(await first, /answered/);
      assert.equal(getInstance("waiting")?.pid, null);
    },
  );

  for (const method of ["cancel", "disconnect"]) {
    await t.test(
      `${method} while waiting for a router releases the pool without loading a model`,
      async (t) => {
        await supervisor.shutdownAll();
        const target = await seedRouter(method, { bytes: 90 });
        const neighbor = method + "-peer";
        await seedRouter(neighbor, { bytes: 10 });
        const events = join(cwd, "events");
        writeFileSync(events, "");
        const unavailable = join(cwd, method + ".unavailable");
        writeFileSync(unavailable, "");
        const controller = new AbortController();
        let status: number | undefined;
        const request = chat(method, controller.signal).then((response) => {
          status = response.status;
        });
        t.after(async () => {
          rmSync(unavailable, { force: true });
          await request;
        });
        await until(
          () => readFileSync(events, "utf8").split("unavailable").length >= 3,
        );
        assert.ok(computeDomainCoordinator.busyTargetIds().has(target.id));
        if (method === "cancel") {
          const entry = apiProxyInflight.snapshotByModel().get(method)?.[0];
          assert.ok(entry);
          const result = await apiProxyInflight.requestControl(
            entry.id,
            "cancel",
          );
          assert.equal(result.status, "ok");
        } else {
          controller.abort();
        }
        await until(
          () => status !== undefined,
          "cancellation must not wait for the model list",
        );
        assert.equal(status, 499);
        assert.ok(!computeDomainCoordinator.busyTargetIds().has(target.id));
        assert.match(await (await chat(neighbor)).text(), /answered/);
        assert.doesNotMatch(
          readFileSync(events, "utf8"),
          new RegExp(method + " (load|chat)"),
        );
      },
    );
  }
});
