import {
  apiProxyClientAbortErrorCode,
  InstanceCreateSchema,
  instanceEndpointId,
} from "@arriero/core";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { config } from "../config.js";
import { createInstance, getInstance } from "../instances/repository.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import {
  startManagedInstance,
  stopManagedInstance,
} from "../process/managed-lifecycle.js";
import { supervisor } from "../process/supervisor.js";
import { admitInstanceDraw } from "../resources/ledger.js";
import { updateMemoryPool } from "../resources/repository.js";
import { seedHostPool } from "../test/host-pool.js";
import { createProxyClient } from "../test/proxy-client.js";
import { until } from "../test/until.js";
import { unusedPort } from "../test/unused-port.js";
import { pauseIntervalLoops } from "../utils/interval-loop.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { executeApiProxyModelSubRequest } from "./fusion.js";
import {
  buildApiProxyPlanRequest,
  startApiProxyIdleMaintenanceLoop,
} from "./idle-maintenance.js";
import { apiProxyInflight } from "./inflight.js";
import {
  createApiProxyQuickRoute,
  getApiProxyModelByModelId,
  updateApiProxyTarget,
} from "./repository.js";
import {
  apiProxyInstanceReservation,
  reserveApiProxyInstances,
} from "./run-reservation.js";
import { serveTargetId } from "./serve-target-id.js";
import { listApiProxyTraces } from "./traces-repository.js";

const server = `
import { createServer } from "node:http";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
if (!process.argv.includes("--port")) process.exit(0);
let active = 0;
if (existsSync("slow-stop")) process.on("SIGTERM", async () => {
  while (existsSync("slow-stop")) await pause(10);
  process.exit(0);
});
while (existsSync("slow-start")) await pause(10);
createServer(async(req,res)=>{
  if (req.url !== "/v1/chat/completions") {
    res.setHeader("content-type","application/json");
    if (req.url === "/slots") {
      const slots = JSON.stringify([{id:0,is_processing:active>0}]);
      if (existsSync("slow-slots")) await pause(300);
      return res.end(slots);
    }
    return res.end('{"data":[{"id":"fixture"}]}');
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const prompt = JSON.parse(body).messages[0].content;
  active++;
  res.once("close", () =>
    setTimeout(() => active--, existsSync("slow-slot-release") ? 900 : 0),
  );
  appendFileSync("arrivals",prompt+"\\n");
  res.setHeader("content-type","text/event-stream");
  res.write("data: "+JSON.stringify({choices:[{index:0,delta:{content:prompt},finish_reason:null}]})+"\\n\\n");
  while (prompt === "first" && !existsSync("release") && !res.destroyed) await pause(10);
  res.end("data: [DONE]\\n\\n");
}).listen(Number(process.argv[process.argv.indexOf("--port")+1]),"127.0.0.1");
`;

test(
  "memory contention across managed proxy requests",
  { timeout: 150000 },
  async (t) => {
    const cwd = config.dataDir;
    const release = () => writeFileSync(join(cwd, "release"), "");
    t.after(async () => {
      release();
      await supervisor.shutdownAll();
    });
    seedHostPool();
    mkdirSync(config.enginesDir, { recursive: true });
    for (const concurrencyLimit of [1, 2]) {
      const id = `fixture-${concurrencyLimit}`;
      writeFileSync(
        join(config.enginesDir, `${id}.json`),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: "Fixture",
          launch: { prefix: ["server.mjs"] },
          concurrencyLimit,
        }),
      );
    }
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
      concurrencyLimit = 1,
    ) {
      createInstance(
        InstanceCreateSchema.parse({
          name,
          kind: "openai-server",
          cwd,
          binaryPathRefId,
          engineConfig: {
            type: "openai-server",
            definitionId: `fixture-${concurrencyLimit}`,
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
    const { app, chat, delegated, cancel: cancelRequest } = createProxyClient();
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
        const holder = await computeDomainCoordinator.acquire({
          targetId: "active",
          domains: ["host"],
          priority: 150,
          preemptible: false,
          decide: () => ({ type: "admit" }),
        });
        t.after(() => holder.release());
        const pending = chat("first", "canceled-on-admission");
        await until(() =>
          computeDomainCoordinator.wantedTargetIds().has(first),
        );
        holder.release();
        assert.ok(computeDomainCoordinator.busyTargetIds().has(first));
        await cancelRequest("first");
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
        const returning = delegated("first", "return");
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
    const llamaPath = join(cwd, "llama-server.mjs");
    writeFileSync(llamaPath, "#!" + process.execPath + "\n" + server, {
      mode: 0o755,
    });
    const llamaRef = createPathCatalogEntry({
      name: "synthetic llama",
      kind: "binary",
      path: llamaPath,
    }).id;
    async function seedLlama(
      name: string,
      evictionPolicy: "preemptible" | "idle-only",
    ) {
      createInstance(
        InstanceCreateSchema.parse({
          name,
          kind: "llama-server",
          binaryPathRefId: llamaRef,
          cwd,
          args: {
            "--host": "127.0.0.1",
            "--port": await unusedPort(),
            "--hf-repo": "stub/" + name,
            "--parallel": 1,
          },
          scheduling: { evictionPolicy },
          memory: [{ poolId: "host", bytes: 90 }],
        }),
      );
      return createApiProxyQuickRoute({
        modelId: name,
        targetName: name,
        model: null,
        endpointId: instanceEndpointId(name),
      }).target.id;
    }
    async function reset() {
      await supervisor.shutdownAll();
      updateMemoryPool("host", { capacityBytes: 100 });
      writeFileSync(arrivals, "");
      rmSync(join(cwd, "release"), { force: true });
      rmSync(join(cwd, "slow-slots"), { force: true });
      rmSync(join(cwd, "slow-start"), { force: true });
      rmSync(join(cwd, "slow-slot-release"), { force: true });
    }

    await t.test(
      "a higher-priority switch runs before newer requests for the model it replaces",
      async (t) => {
        await reset();
        t.after(release);
        const answer = (instanceId: string, content: string, priority = 100) =>
          delegated(instanceId, content, { priority }).then((r) => r.text());
        const requests = [answer("first", "first"), answer("first", "refill")];
        const waiting = () => computeDomainCoordinator.waitingRequestIds().size;
        await until(() => waiting() === 1);
        requests.push(answer("peer", "urgent", 200));
        await until(() => waiting() === 2);
        await until(() => readFileSync(arrivals, "utf8") === "first\n");
        release();
        for (const body of await Promise.all(requests)) {
          assert.match(body, /\[DONE\]/);
        }
        assert.equal(readFileSync(arrivals, "utf8"), "first\nurgent\nrefill\n");
      },
    );

    await t.test(
      "a neighbor that is still starting keeps its memory",
      async (t) => {
        await reset();
        const slowStart = join(cwd, "slow-start");
        t.after(() => rmSync(slowStart, { force: true }));
        writeFileSync(slowStart, "");
        const neighbor = getInstance("peer");
        assert.ok(neighbor);
        await startManagedInstance(neighbor);
        const queued = chat("first", "after start");
        await until(
          () => computeDomainCoordinator.waitingRequestIds().size === 1,
        );
        await pause(700);
        assert.equal(computeDomainCoordinator.busyTargetIds().size, 0);
        assert.equal(getInstance("first")?.pid, null);
        rmSync(slowStart);
        assert.match(await (await queued).text(), /after start[\s\S]*\[DONE\]/);
        assert.equal(getInstance("peer")?.pid, null);
      },
    );

    await t.test(
      "an operator stop keeps the draw until exit before a queued start",
      async (t) => {
        await reset();
        const slowStop = join(cwd, "slow-stop");
        const finishStop = () => rmSync(slowStop, { force: true });
        t.after(finishStop);
        writeFileSync(slowStop, "");
        await (await chat("next", "protected")).text();
        const cancel = new AbortController();
        t.after(() => cancel.abort());
        const pending = chat("peer", "after-stop", cancel.signal);
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        await stopManagedInstance("next", { reason: "operator" });
        assert.equal(getInstance("next")?.status, "stopping");
        const { request } = await buildApiProxyPlanRequest({
          mode: "request",
          requestedTargetId: peer,
          forExecution: true,
        });
        assert.ok(
          request.targets.find((item) => item.id === next)?.holdsMemory,
        );
        assert.equal(
          admitInstanceDraw([{ poolId: "host", bytes: 90 }]).ok,
          false,
        );
        await pause(700);
        assert.equal(computeDomainCoordinator.waitingRequestIds().size, 1);
        assert.equal(getInstance("peer")?.pid, null);
        finishStop();
        assert.match(await (await pending).text(), /after-stop[\s\S]*\[DONE\]/);
        assert.equal(getInstance("next")?.status, "exited");
      },
    );

    await t.test(
      "a queued switch leaves a free slot for a higher-priority delegated request",
      async (t) => {
        await reset();
        await seed("parallel", 90, "idle-only", 2);
        const cancel = new AbortController();
        t.after(() => {
          cancel.abort();
          release();
        });
        const stream = (await delegated("parallel", "first")).text();
        const pid = getInstance("parallel")?.pid;
        assert.ok(pid);
        const swap = chat("peer", "switch", cancel.signal).then((r) =>
          r.text(),
        );
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        assert.ok(!computeDomainCoordinator.busyTargetIds().has(peer));
        const followup = await delegated("parallel", "more", {
          priority: 150,
        });
        assert.equal(followup.status, 200);
        assert.match(await followup.text(), /more/);
        assert.equal(getInstance("parallel")?.pid, pid);
        assert.equal(readFileSync(arrivals, "utf8"), "first\nmore\n");
        release();
        assert.match(await stream, /first[\s\S]*\[DONE\]/);
        assert.match(await swap, /switch/);
        assert.equal(readFileSync(arrivals, "utf8"), "first\nmore\nswitch\n");
      },
    );

    await t.test(
      "a displaced instance can serve more requests after reloading alongside the stream",
      async (t) => {
        await reset();
        t.after(release);
        await seed("old", 50);
        await seed("other", 50);
        await seed("long", 50);
        await (await chat("old", "old")).text();
        await (await chat("other", "other")).text();
        const stream = (await chat("long", "first")).text();
        assert.equal(getInstance("old")?.status, "exited");
        assert.match(await (await chat("old", "reload")).text(), /reload/);
        assert.equal(getInstance("other")?.status, "exited");
        const pid = getInstance("old")?.pid;
        assert.ok(pid);
        const followup = await chat("old", "again", AbortSignal.timeout(2500));
        assert.equal(followup.status, 200);
        assert.match(await followup.text(), /again/);
        assert.equal(getInstance("old")?.pid, pid);
        release();
        await stream;
      },
    );

    for (const { name, send, slowSlots } of [
      { name: "local", send: chat, slowSlots: false },
      { name: "delegated", send: delegated, slowSlots: false },
      { name: "slow-local", send: chat, slowSlots: true },
      { name: "slow-delegated", send: delegated, slowSlots: true },
    ]) {
      await t.test(
        name +
          " requests sharing a busy llama slot across aliases drain for a starved switch",
        async (t) => {
          await reset();
          if (slowSlots) writeFileSync(join(cwd, "slow-slots"), "");
          t.after(release);
          const active = await seedLlama(name, "idle-only");
          const alias = createApiProxyQuickRoute({
            modelId: name + "-alias",
            targetName: name + "-alias",
            endpointId: instanceEndpointId(name),
            model: null,
          }).target.id;
          const streaming = (await send(name, "first")).text();
          const { request, evictableWhenIdle } = await buildApiProxyPlanRequest(
            {
              mode: "request",
              requestedTargetId: active,
            },
          );
          const swap = chat("peer", "switch").then((r) => r.text());
          await until(() =>
            computeDomainCoordinator.wantedTargetIds().has(peer),
          );
          const refill = send(name, "refill").then((r) => r.text());
          await pause(2100);
          for (const id of [active, alias]) {
            assert.ok(evictableWhenIdle.has(id));
            assert.equal(
              request.targets.find((item) => item.id === id)?.runtime
                ?.activeRequests,
              1,
            );
          }
          release();
          await streaming;
          assert.match(await swap, /switch/);
          assert.match(await refill, /refill/);
          assert.equal(
            readFileSync(arrivals, "utf8"),
            "first\nswitch\nrefill\n",
          );
        },
      );
    }

    await t.test(
      "a budget reduction just before release keeps the cold waiter off the idle lease",
      async (t) => {
        await reset();
        updateMemoryPool("host", { capacityBytes: 180 });
        updateApiProxyTarget(next, { priority: 150, idleUnloadMs: 350 });
        const cancel = new AbortController();
        t.after(() => {
          release();
          cancel.abort();
          updateApiProxyTarget(next, { priority: 100, idleUnloadMs: null });
        });
        const stream = (await chat("next", "first")).text();
        const waiting = chat("peer", "after-release", cancel.signal);
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        updateMemoryPool("host", { capacityBytes: 100 });
        release();
        await stream;
        assert.ok(!computeDomainCoordinator.busyTargetIds().has(peer));
        t.after(startApiProxyIdleMaintenanceLoop({ intervalMs: 50 }));
        await until(() => getInstance("next")?.status === "exited");
        const result = await waiting;
        assert.equal(result.status, 200);
        assert.match(await result.text(), /after-release/);
      },
    );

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
      "benchmark reservation restores its displaced process before pinning the pool",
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
        assert.ok(handle.freshProcess);
        assert.equal(getInstance("peer")?.status, "exited");
        assert.ok(getInstance("first")?.pid);
        assert.equal(
          computeDomainCoordinator.tryAcquireMaintenance(["host"]),
          null,
        );
      },
    );

    await t.test(
      "reservation fails without overcommitting a protected neighbor and releases its lease",
      async (t) => {
        await reset();
        t.after(release);
        const streaming = (await chat("first", "first")).text();
        const pending = chat("next", "protected").then((r) => r.text());
        await until(queued);
        const reserved = reserveApiProxyInstances({
          runId: "blocked",
          label: "replay",
          instanceName: "first",
          expectedEndAt: null,
          drainTimeoutMs: 7500,
        });
        release();
        await assert.rejects(reserved, /does not fit/);
        await streaming;
        assert.match(await pending, /protected/);
        assert.equal(getInstance("first")?.pid, null);
        assert.ok(getInstance("next")?.pid);
        assert.equal(apiProxyInstanceReservation("first"), null);
        const lease = computeDomainCoordinator.tryAcquireMaintenance(["host"]);
        assert.ok(lease);
        lease.release();
      },
    );

    await t.test(
      "a slot that stays busy after its request does not fail the restore",
      async (t) => {
        await reset();
        await seedLlama("lingering", "idle-only");
        await (await chat("first", "resident")).text();
        const streaming = (await chat("first", "first")).text();
        const pending = chat("lingering", "displacing").then((r) => r.text());
        await until(
          () => computeDomainCoordinator.waitingRequestIds().size === 1,
        );
        writeFileSync(join(cwd, "slow-slot-release"), "");
        const reserved = reserveApiProxyInstances({
          runId: "lingering",
          label: "replay",
          instanceName: "first",
          expectedEndAt: null,
          drainTimeoutMs: 7500,
        });
        release();
        await streaming;
        assert.match(await pending, /displacing[\s\S]*\[DONE\]/);
        const handle = await reserved;
        t.after(() => handle.release());
        assert.ok(getInstance("first")?.pid);
        assert.equal(getInstance("lingering")?.pid, null);
      },
    );

    await t.test(
      "a reservation refuses queued requests that a protected neighbor blocks",
      async (t) => {
        await reset();
        await (await chat("next", "protected")).text();
        const stop = new AbortController();
        t.after(() => stop.abort());
        const request = chat("first", "stuck", stop.signal);
        const branch = fusion(stop.signal);
        await until(
          () =>
            computeDomainCoordinator.wantedTargetIds().has(first) &&
            computeDomainCoordinator.wantedTargetIds().has(peer),
        );
        const handle = await reserveApiProxyInstances({
          runId: "stalled",
          label: "replay",
          instanceName: "next",
          expectedEndAt: null,
          drainTimeoutMs: 7500,
        });
        t.after(() => handle.release());
        const refused = await request;
        assert.equal(refused.status, 503);
        assert.equal(refused.headers.get("retry-after"), "60");
        assert.match(await refused.text(), /arriero_proxy_instance_reserved/);
        const result = await branch;
        assert.ok(!result.ok);
        assert.equal(result.diagnostic.code, "arriero_proxy_instance_reserved");
        assert.ok(getInstance("next")?.pid);
      },
    );

    function fusion(signal: AbortSignal) {
      const model = getApiProxyModelByModelId("peer");
      assert.ok(model);
      return executeApiProxyModelSubRequest({
        targetId: peer,
        model,
        signal,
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
    }

    async function suspendStream(t: TestContext, modelId: string) {
      await reset();
      const low = await seedLlama(modelId, "preemptible");
      updateApiProxyTarget(low, { priority: 10 });
      const cancel = new AbortController();
      t.after(() => {
        cancel.abort();
        release();
      });
      const pending = chat(modelId, "first", cancel.signal);
      await until(() => readFileSync(arrivals, "utf8") === "first\n");
      const branch = await fusion(AbortSignal.timeout(8500));
      assert.ok(branch.ok, JSON.stringify(branch));
      assert.ok(computeDomainCoordinator.wantedTargetIds().has(low));
      assert.ok(!computeDomainCoordinator.busyTargetIds().has(low));
      return { low, pending };
    }

    await t.test(
      "reservation waits for idle unload to unblock queued and suspended requests",
      async (t) => {
        const { pending } = await suspendStream(t, "resume-before-replay");
        updateApiProxyTarget(peer, { idleUnloadMs: 4500 });
        updateApiProxyTarget(first, { priority: 10 });
        t.after(() => {
          updateApiProxyTarget(peer, { idleUnloadMs: null });
          updateApiProxyTarget(first, { priority: 100 });
        });
        t.after(startApiProxyIdleMaintenanceLoop({ intervalMs: 50 }));
        const queued = chat("first", "before-replay").then((r) => r.text());
        await until(() =>
          computeDomainCoordinator.wantedTargetIds().has(first),
        );
        release();
        const handle = await reserveApiProxyInstances({
          runId: "idle-drain",
          label: "replay",
          instanceName: "peer",
          expectedEndAt: null,
          drainTimeoutMs: 14000,
        });
        t.after(() => handle.release());
        const resumed = await pending;
        assert.equal(resumed.status, 200);
        assert.match(await resumed.text(), /\[DONE\]/);
        assert.match(await queued, /before-replay[\s\S]*\[DONE\]/);
        assert.ok(getInstance("peer")?.pid);
      },
    );

    await t.test(
      "reservation preserves Retry-After when a suspended request cannot drain in time",
      async (t) => {
        const { pending } = await suspendStream(t, "blocked-before-replay");
        updateApiProxyTarget(peer, { idleUnloadMs: 60000 });
        t.after(() => {
          updateApiProxyTarget(peer, { idleUnloadMs: null });
        });
        const handle = await reserveApiProxyInstances({
          runId: "blocked-resume",
          label: "replay",
          instanceName: "peer",
          expectedEndAt: null,
          drainTimeoutMs: 7500,
        });
        t.after(() => handle.release());
        const response = await pending;
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("retry-after"), "60");
        assert.match(await response.text(), /arriero_proxy_instance_reserved/);
      },
    );

    await t.test(
      "a suspended stream reports a newly impossible memory plan without blaming the client",
      async (t) => {
        const { low, pending } = await suspendStream(t, "suspended");
        updateMemoryPool("host", { capacityBytes: 60 });
        await until(() => !computeDomainCoordinator.wantedTargetIds().has(low));
        const result = await pending;
        assert.equal(result.status, 503);
        assert.match(await result.text(), /arriero_proxy_plan_blocked/);
        const trace = listApiProxyTraces({ modelId: "suspended" })[0];
        assert.equal(trace?.errorCode, "arriero_proxy_plan_blocked");
        assert.match(trace?.errorMessage ?? "", /does not fit/);
        assert.equal(readFileSync(arrivals, "utf8"), "first\nfusion\n");
      },
    );
    await t.test("an operator can cancel a suspended stream", async (t) => {
      const modelId = "cancel-suspended";
      const { low, pending } = await suspendStream(t, modelId);
      await cancelRequest(modelId);
      const result = await pending;
      assert.equal(result.status, 499);
      assert.equal(await result.text(), "");
      const trace = listApiProxyTraces({ modelId })[0];
      assert.equal(trace?.errorCode, apiProxyClientAbortErrorCode);
      assert.match(trace?.errorMessage ?? "", /Operator canceled/);
      assert.ok(!computeDomainCoordinator.wantedTargetIds().has(low));
    });

    await t.test(
      "Fusion leaves a delegated stream of equal priority running",
      async (t) => {
        await reset();
        const low = await seedLlama("shared", "preemptible");
        updateApiProxyTarget(low, { priority: 10 });
        const cancel = new AbortController();
        t.after(() => {
          cancel.abort();
          release();
        });
        const stream = delegated("shared", "first").then((r) => r.text());
        await until(() => readFileSync(arrivals, "utf8") === "first\n");
        const branch = fusion(
          AbortSignal.any([cancel.signal, AbortSignal.timeout(10000)]),
        );
        await until(() => computeDomainCoordinator.wantedTargetIds().has(peer));
        await pause(1200);
        assert.ok(
          computeDomainCoordinator.busyTargetIds().has(serveTargetId("shared")),
        );
        release();
        assert.match(await stream, /first[\s\S]*\[DONE\]/);
        const result = await branch;
        assert.ok(result.ok, JSON.stringify(result));
        assert.equal(readFileSync(arrivals, "utf8"), "first\nfusion\n");
      },
    );
    await t.test(
      "Fusion preempts through a second alias and the stream resumes after idle unload",
      async (t) => {
        await reset();
        const low = await seedLlama("background", "preemptible");
        const alias = createApiProxyQuickRoute({
          modelId: "aa",
          targetName: "aa",
          endpointId: instanceEndpointId("background"),
          model: null,
        }).target.id;
        updateApiProxyTarget(alias, { priority: 10 });
        updateApiProxyTarget(low, { priority: 10 });
        updateApiProxyTarget(peer, { idleUnloadMs: 800 });
        const cancel = new AbortController();
        t.after(() => {
          cancel.abort();
          release();
          updateApiProxyTarget(peer, { idleUnloadMs: null });
        });
        const stream = chat("background", "first", cancel.signal).then((r) =>
          r.text(),
        );
        await until(() => readFileSync(arrivals, "utf8") === "first\n");
        const result = await fusion(AbortSignal.timeout(8500));
        assert.ok(result.ok, JSON.stringify(result));
        assert.ok(computeDomainCoordinator.wantedTargetIds().has(low));
        assert.ok(!computeDomainCoordinator.busyTargetIds().has(low));
        release();
        t.after(startApiProxyIdleMaintenanceLoop({ intervalMs: 50 }));
        await until(() => getInstance("peer")?.status === "exited");
        await until(
          () => readFileSync(arrivals, "utf8") === "first\nfusion\nfirst\n",
        );
        assert.match(await stream, /\[DONE\]/);
        assert.equal(computeDomainCoordinator.wantedTargetIds().size, 0);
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
        const branch = fusion(
          AbortSignal.any([stopBranch.signal, AbortSignal.timeout(10000)]),
        );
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
