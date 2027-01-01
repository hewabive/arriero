import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { config } from "../config.js";
import { createInstance } from "../instances/repository.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { supervisor } from "../process/supervisor.js";
import { unusedPort } from "../test/unused-port.js";
import { registerOpenAiProxyRoutes } from "./protocol-routes.js";
import { createApiProxyQuickRoute } from "./repository.js";

const router = `
import { createServer } from "node:http";
if (!process.argv.includes("--port")) process.exit(0);
const loaded = { small: false, large: false };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://router");
  let text = "";
  for await (const chunk of req) text += chunk;
  const body = text ? JSON.parse(text) : {};
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/health") return res.end('{"status":"ok"}');
  if (url.pathname === "/props") return res.end('{"role":"router"}');
  if (url.pathname === "/slots") return res.end('[{"id":0,"is_processing":false}]');
  if (url.pathname === "/v1/models") {
    const data = Object.entries(loaded).map(([id, ready]) => ({
      id,
      status: { value: ready ? "loaded" : "unloaded" },
    }));
    return res.end(JSON.stringify({ data }));
  }
  if (url.pathname === "/models/load") {
    loaded[body.model] = true;
    return res.end('{"success":true}');
  }
  res.setHeader("content-type", "text/event-stream");
  const content = loaded[body.model] ? "answered" : "not loaded";
  res.write("data: "+JSON.stringify({choices:[{index:0,delta:{content},finish_reason:null}]})+"\\n\\n");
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
  async function seedRouter(name: string, listenDelayMs: number) {
    createInstance(
      InstanceCreateSchema.parse({
        name,
        kind: "llama-server",
        binaryPathRefId,
        cwd,
        env: { LISTEN_DELAY_MS: String(listenDelayMs) },
        args: {
          "--host": "127.0.0.1",
          "--port": await unusedPort(),
          "--models-preset": preset,
        },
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

  await t.test(
    "a request waits for a router that is slow to start listening",
    async () => {
      await seedRouter("slow-router", 1200);
      const response = await chat("slow-router");
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.match(body, /answered/);
    },
  );
});
