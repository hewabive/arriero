import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { config } from "../config.js";
import { createInstance, getInstance } from "../instances/repository.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { supervisor } from "../process/supervisor.js";
import {
  RESOURCES_FILE,
  resetResourcePoolsCache,
  updateMemoryPool,
} from "../resources/repository.js";
import { registerProxyRoutes } from "../routes/proxy.routes.js";
import { until } from "../test/until.js";
import { unusedPort } from "../test/unused-port.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { registerOpenAiProxyRoutes } from "./protocol-routes.js";
import { createApiProxyQuickRoute } from "./repository.js";
import { serveTargetId } from "./serve-target-id.js";
import { listApiProxyTraces } from "./traces-repository.js";

const server = `
import { createServer } from "node:http";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
createServer(async(req,res)=>{
  if (req.url !== "/v1/chat/completions") {
    res.setHeader("content-type","application/json");
    return res.end('{"data":[{"id":"fixture"}]}');
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const prompt = JSON.parse(body).messages[0].content;
  appendFileSync("arrivals",prompt+"\\n");
  res.setHeader("content-type","text/event-stream");
  res.write("data: "+JSON.stringify({choices:[{index:0,delta:{content:prompt},finish_reason:null}]})+"\\n\\n");
  while (prompt === "first" && !existsSync("release")) await pause(10);
  res.end("data: [DONE]\\n\\n");
}).listen(Number(process.argv[process.argv.indexOf("--port")+1]),"127.0.0.1");
`;

test(
  "memory contention queues a switch until the active stream finishes",
  { timeout: 25000 },
  async (t) => {
    const cwd = config.dataDir;
    const release = () => writeFileSync(join(cwd, "release"), "");
    t.after(async () => {
      release();
      await supervisor.shutdownAll();
    });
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
    writeFileSync(join(cwd, "server.mjs"), server);
    const binaryPathRefId = createPathCatalogEntry({
      name: "node",
      path: process.execPath,
      kind: "binary",
      engineKind: "openai-server",
    }).id;
    async function seed(
      name: string,
      bytes: number,
      evictionPolicy: "idle-only" | "never" = "idle-only",
    ) {
      createInstance(
        InstanceCreateSchema.parse({
          name,
          kind: "openai-server",
          cwd,
          binaryPathRefId,
          positionalArgs: ["server.mjs"],
          engineConfig: { type: "openai-server", servedModelName: "fixture" },
          args: { "--host": "127.0.0.1", "--port": await unusedPort() },
          scheduling: { evictionPolicy },
          memory: [{ poolId: "host", bytes }],
        }),
      );
      return createApiProxyQuickRoute({
        targetName: name,
        modelId: name,
        model: null,
        endpointId: instanceEndpointId(name),
      }).target.id;
    }
    const first = await seed("first", 90);
    const next = await seed("next", 90, "never");
    await seed("oversized", 101);
    const app = new Hono();
    registerProxyRoutes(app);
    registerOpenAiProxyRoutes(app, "/v1");
    const chat = (
      model: string,
      content: string,
      signal = AbortSignal.timeout(15000),
    ) =>
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
        body: JSON.stringify({
          model,
          stream: true,
          messages: [{ role: "user", content }],
        }),
      });
    const impossible = await chat(
      "oversized",
      "oversized",
      AbortSignal.timeout(2000),
    );
    assert.equal(impossible.status, 503);
    assert.match(await impossible.text(), /arriero_proxy_plan_blocked/);
    const stream = await chat("first", "first");
    assert.equal(stream.status, 200);
    const body = stream.text();
    const queued = () => computeDomainCoordinator.wantedTargetIds().has(next);
    const abort = new AbortController();
    const canceled = chat("next", "canceled", abort.signal);
    await until(queued);
    abort.abort();
    assert.match(await (await canceled).text(), /aborted while queued/);
    assert.ok(!queued());
    const waiting = chat("next", "second");
    await until(queued);
    assert.deepEqual([...computeDomainCoordinator.busyTargetIds()], [first]);
    assert.equal(getInstance("next")?.pid, null);
    release();
    assert.match(await body, /first[\s\S]*\[DONE\]/);
    const response = await waiting;
    assert.equal(response.status, 200);
    assert.match(await response.text(), /second[\s\S]*\[DONE\]/);
    assert.equal(getInstance("first")?.status, "exited");
    assert.equal(
      readFileSync(join(cwd, "arrivals"), "utf8"),
      "first\nsecond\n",
    );
    assert.equal(computeDomainCoordinator.wantedTargetIds().size, 0);
    const trace = listApiProxyTraces({ modelId: "next" }).find(
      (t) => t.status === 200,
    );
    assert.ok(trace?.queueMs);
    assert.deepEqual(trace.displacedTargetIds, [first]);

    await t.test(
      "a reduced budget can make a queued request impossible",
      async () => {
        const pending = chat("first", "blocked");
        await until(() =>
          computeDomainCoordinator.wantedTargetIds().has(first),
        );
        updateMemoryPool("host", { capacityBytes: 80 });
        const failed = await pending;
        assert.equal(failed.status, 503);
        assert.match(await failed.text(), /arriero_proxy_plan_blocked/);
        assert.equal(computeDomainCoordinator.wantedTargetIds().size, 0);
        assert.equal(getInstance("first")?.pid, null);
        updateMemoryPool("host", { capacityBytes: 100 });
      },
    );

    await t.test(
      "a budget change unblocks a delegated request with a temporary target",
      async () => {
        const pid = getInstance("next")?.pid;
        assert.ok(pid);
        const returning = app.request("/api/proxy/serve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({
            instanceId: "first",
            protocol: "openai",
            endpoint: "chat.completions",
            stream: true,
            body: {
              model: "first",
              stream: true,
              messages: [{ role: "user", content: "return" }],
            },
          }),
        });
        await until(() =>
          computeDomainCoordinator
            .wantedTargetIds()
            .has(serveTargetId("first")),
        );
        assert.equal(computeDomainCoordinator.busyTargetIds().size, 0);
        updateMemoryPool("host", { capacityBytes: 180 });
        assert.match(await (await returning).text(), /return[\s\S]*\[DONE\]/);
        assert.equal(getInstance("next")?.pid, pid);
        assert.equal(computeDomainCoordinator.wantedTargetIds().size, 0);
      },
    );
  },
);
