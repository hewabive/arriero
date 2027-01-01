import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { config } from "../config.js";
import { createInstance, getInstance } from "../instances/repository.js";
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
    { listenDelayMs = 0, bytes = 0 } = {},
  ) {
    createInstance(
      InstanceCreateSchema.parse({
        name,
        kind: "llama-server",
        binaryPathRefId,
        cwd,
        env: { LISTEN_DELAY_MS: String(listenDelayMs), ROUTER_NAME: name },
        args: {
          "--host": "127.0.0.1",
          "--port": await unusedPort(),
          "--models-preset": preset,
        },
        memory: bytes ? [{ poolId: "host", bytes }] : [],
      }),
    );
    createApiProxyQuickRoute({
      targetName: name,
      modelId: name,
      model: "small",
      endpointId: instanceEndpointId(name),
    });
  }
  const app = new Hono();
  registerOpenAiProxyRoutes(app, "/v1");
  registerProxyRoutes(app);
  const chat = async (model: string) =>
    app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(15000),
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
});
