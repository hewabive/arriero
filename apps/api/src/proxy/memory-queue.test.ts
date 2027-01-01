import {
  apiProxyClientAbortErrorCode,
  InstanceCreateSchema,
  instanceEndpointId,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  updateMemoryPool,
} from "../resources/repository.js";
import { registerProxyRoutes } from "../routes/proxy.routes.js";
import { until } from "../test/until.js";
import { unusedPort } from "../test/unused-port.js";
import { pauseIntervalLoops } from "../utils/interval-loop.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { executeApiProxyModelSubRequest } from "./fusion.js";
import { startApiProxyIdleMaintenanceLoop } from "./idle-maintenance.js";
import { apiProxyInflight } from "./inflight.js";
import { registerOpenAiProxyRoutes } from "./protocol-routes.js";
import {
  createApiProxyQuickRoute,
  getApiProxyModelByModelId,
  updateApiProxyTarget,
} from "./repository.js";
import { reserveApiProxyInstances } from "./run-reservation.js";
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
  "memory contention across managed proxy requests",
  { timeout: 75000 },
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
    mkdirSync(config.enginesDir, { recursive: true });
    writeFileSync(
      join(config.enginesDir, "fixture.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "fixture",
        name: "Fixture",
        launch: { prefix: ["server.mjs"] },
        concurrencyLimit: 1,
      }),
    );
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
      evictionPolicy: "idle-only" | "never" | "preemptible" = "idle-only",
    ) {
      createInstance(
        InstanceCreateSchema.parse({
          name,
          kind: "openai-server",
          cwd,
          binaryPathRefId,
          engineConfig: {
            type: "openai-server",
            definitionId: "fixture",
            servedModelName: "fixture",
          },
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
    const peer = await seed("peer", 90);
    await seed("oversized", 101);
    const app = new Hono();
    registerProxyRoutes(app);
    registerOpenAiProxyRoutes(app, "/v1");
    const chat = async (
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
    await t.test(
      "cancel on admission releases the lease before model startup",
      async (t) => {
        const maintenance = computeDomainCoordinator.tryAcquireMaintenance([
          "host",
        ]);
        assert.ok(maintenance);
        t.after(() => maintenance.release());
        const pending = chat("first", "canceled-on-admission");
        await until(() =>
          computeDomainCoordinator.wantedTargetIds().has(first),
        );
        const entry = apiProxyInflight.snapshotByModel().get("first")?.[0];
        assert.ok(entry);
        maintenance.release();
        assert.ok(computeDomainCoordinator.busyTargetIds().has(first));
        const control = await apiProxyInflight.requestControl(
          entry.id,
          "cancel",
        );
        assert.equal(control.status, "ok");
        assert.equal((await pending).status, 499);
        assert.equal(computeDomainCoordinator.wantedTargetIds().size, 0);
        assert.equal(getInstance("first")?.pid, null);
      },
    );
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
    await t.test(
      "an operator can cancel a memory waiter without interrupting the active stream",
      async () => {
        const pending = chat("next", "operator-canceled");
        await until(queued);
        const entry = apiProxyInflight
          .snapshotByModel()
          .get("next")
          ?.find((request) => request.phase === "queued");
        assert.ok(entry);
        assert.ok(entry.controls.cancel.available);
        const cancel = async () => {
          const control = await app.request(
            `/api/proxy/inflight/${entry.id}/control/cancel`,
            {
              method: "POST",
            },
          );
          return (await control.json()).data.status;
        };
        assert.equal(await cancel(), "ok");
        const response = await pending;
        assert.equal(response.status, 499);
        assert.equal(await response.text(), "");
        assert.ok(!queued());
        assert.deepEqual(
          [...computeDomainCoordinator.busyTargetIds()],
          [first],
        );
        assert.equal(getInstance("next")?.pid, null);
        assert.equal(await cancel(), "not-found");
        const trace = listApiProxyTraces({ modelId: "next" }).find(
          (t) => t.status === 499,
        );
        assert.ok(trace);
        assert.equal(trace.errorCode, apiProxyClientAbortErrorCode);
        assert.match(trace.errorMessage ?? "", /Operator canceled/);
        assert.notEqual(trace.queueMs, null);
        assert.deepEqual(trace.schedulerActions, []);
      },
    );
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

    const arrivals = join(cwd, "arrivals");
    async function reset() {
      await supervisor.shutdownAll();
      updateMemoryPool("host", { capacityBytes: 100 });
      writeFileSync(arrivals, "");
      rmSync(join(cwd, "release"), { force: true });
    }

    await t.test(
      "an idle timeout can free a protected resident for a waiting peer",
      async (t) => {
        await reset();
        await (await chat("next", "protected")).text();
        updateApiProxyTarget(next, { idleUnloadMs: 250 });
        t.after(() => {
          updateApiProxyTarget(next, { idleUnloadMs: null });
        });
        const pending = chat("first", "after-idle", AbortSignal.timeout(7500));
        await until(() =>
          computeDomainCoordinator.wantedTargetIds().has(first),
        );
        pauseIntervalLoops(true);
        t.after(() => pauseIntervalLoops(false));
        t.after(startApiProxyIdleMaintenanceLoop({ intervalMs: 50 }));
        const result = await pending;
        assert.equal(result.status, 200);
        assert.match(await result.text(), /after-idle/);
        assert.equal(getInstance("next")?.status, "exited");
      },
    );

    await t.test(
      "a starved switch precedes a slot refill and the displaced model can return",
      async () => {
        await reset();
        const streaming = (await chat("first", "first")).text();
        const swap = chat("peer", "swap").then((response) => response.text());
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        const refill = chat("first", "refill").then((response) =>
          response.text(),
        );
        await pause(2100);
        assert.equal(readFileSync(arrivals, "utf8"), "first\n");
        release();
        await streaming;
        assert.match(await swap, /swap/);
        assert.match(await refill, /refill/);
        assert.equal(readFileSync(arrivals, "utf8"), "first\nswap\nrefill\n");
      },
    );

    await t.test(
      "a release drain still refreshes a waiter after a budget change",
      async (t) => {
        await reset();
        await (await chat("next", "protected")).text();
        const pending = chat(
          "first",
          "during-drain",
          AbortSignal.timeout(7500),
        );
        await until(() =>
          computeDomainCoordinator.wantedTargetIds().has(first),
        );
        pauseIntervalLoops(true);
        t.after(() => pauseIntervalLoops(false));
        updateMemoryPool("host", { capacityBytes: 180 });
        const result = await pending;
        assert.equal(result.status, 200);
        assert.match(await result.text(), /during-drain/);
      },
    );

    await t.test(
      "benchmark reservation drains existing work before pinning its residents",
      async (t) => {
        await reset();
        const streaming = (await chat("first", "first")).text();
        const pending = chat(
          "peer",
          "before-reservation",
          AbortSignal.timeout(10000),
        ).then((response) => response.text());
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        const reserved = reserveApiProxyInstances({
          runId: "run",
          label: "replay",
          instanceName: "first",
          expectedEndAt: null,
          drainTimeoutMs: 7500,
        });
        const rejected = await chat("peer", "after-reservation");
        assert.equal(rejected.status, 503);
        assert.match(await rejected.text(), /arriero_proxy_instance_reserved/);
        release();
        await streaming;
        const handle = await reserved;
        t.after(() => handle.release());
        assert.match(await pending, /before-reservation/);
        assert.equal(
          computeDomainCoordinator.tryAcquireMaintenance(["host"]),
          null,
        );
      },
    );

    await t.test(
      "Fusion signals a lower priority preemptible holder before waiting for memory",
      async (t) => {
        await reset();
        const low = await seed("low", 90, "preemptible");
        updateApiProxyTarget(low, { priority: 10 });
        await (await chat("low", "resident")).text();
        const holder = await computeDomainCoordinator.acquire({
          targetId: low,
          domains: ["host"],
          priority: 10,
          preemptible: true,
          decide: ({ holders }) =>
            holders.length ? { type: "wait" } : { type: "admit" },
        });
        const stopBranch = new AbortController();
        t.after(() => {
          stopBranch.abort();
          holder.release();
        });
        const cancel = new AbortController();
        const plain = chat("peer", "ordinary", cancel.signal);
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        assert.equal(holder.preemptSignal.aborted, false);
        cancel.abort();
        assert.match(await (await plain).text(), /aborted while queued/);
        const model = getApiProxyModelByModelId("peer");
        assert.ok(model);
        const branch = executeApiProxyModelSubRequest({
          targetId: peer,
          model,
          signal: AbortSignal.any([
            stopBranch.signal,
            AbortSignal.timeout(10000),
          ]),
          operation: {
            protocol: "openai",
            endpoint: "chat.completions",
            routePath: "/v1/chat/completions",
            transport: "http-json",
          },
          body: {
            model: "peer",
            messages: [{ role: "user", content: "fusion" }],
          },
        });
        await until(() => holder.preemptSignal.aborted);
        assert.equal(readFileSync(arrivals, "utf8"), "resident\n");
        const resume = holder.yield();
        const result = await branch;
        assert.ok(result.ok, JSON.stringify(result));
        await resume;
        assert.equal(readFileSync(arrivals, "utf8"), "resident\nfusion\n");
      },
    );
  },
);
