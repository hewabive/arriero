import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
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
import { seedHostPool } from "../test/host-pool.js";
import { createProxyClient } from "../test/proxy-client.js";
import { until } from "../test/until.js";
import { unusedPort } from "../test/unused-port.js";
import { computeDomainCoordinator } from "./domain-coordinator.js";
import { getApiProxyPlanPreview } from "./idle-maintenance.js";
import { getResidencyHealth } from "./instance-health-cache.js";
import { createApiProxyQuickRoute } from "./repository.js";
import {
  assertReplayCapacity,
  reserveApiProxyInstances,
} from "./run-reservation.js";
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
    const snapshot = process.env.ROUTER_NAME + ".snapshot";
    if (loaded.large && existsSync(snapshot)) log("probe", "large");
    if (loaded.large) await pause(Number(process.env.MODELS_DELAY_MS));
    const data = Object.entries(loaded).map(([id, ready]) => ({
      id,
      status: { value: ready ? "loaded" : "unloaded" },
    }));
    if (existsSync(snapshot) && !loaded.small && !loaded.large) {
      log("empty");
      while (existsSync(snapshot)) await pause(10);
    }
    return res.end(JSON.stringify({ data }));
  }
  if (url.pathname.startsWith("/models/")) {
    const unloading = process.env.ROUTER_NAME + ".unloading";
    if (url.pathname === "/models/unload" && existsSync(unloading)) {
      loaded[body.model] = false;
      log("unloading", body.model);
      while (existsSync(unloading)) await pause(10);
    }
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
  seedHostPool();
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
  const { chat, delegated, cancel } = createProxyClient();
  const events = join(cwd, "events");
  const clearEvents = () => writeFileSync(events, "");
  const recordedEvents = () => readFileSync(events, "utf8").trim().split("\n");
  const assertAnswered = async (response: Response) => {
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(body, /answered/);
  };
  clearEvents();

  await t.test(
    "a request waits for a router that is slow to start listening",
    async () => {
      await seedRouter("slow-router", { listenDelayMs: 1200 });
      await assertAnswered(await chat("slow-router", "ping"));
    },
  );

  await t.test(
    "a router model without a local target keeps its memory until it is unloaded",
    async (t) => {
      await seedRouter("shared-router", { bytes: 90 });
      await seedRouter("peer", { bytes: 90 });
      const release = () => writeFileSync(join(cwd, "release"), "");
      t.after(release);
      clearEvents();
      const stream = delegated("shared-router", "hold", {
        model: "large",
      }).then((r) => r.text());
      await until(() => recordedEvents().includes("shared-router chat large"));
      const swap = chat("peer", "ping");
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
      await assertAnswered(await swap);
      assert.deepEqual(recordedEvents(), [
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
      await assertAnswered(await chat("destination", "ping"));
      await assertAnswered(await chat("source", "ping"));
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
      clearEvents();
      const direct = await requestLlamaModelAction(instance, "load", "large");
      assert.ok(direct.response.ok);
      await assertAnswered(await chat("destination", "ping"));
      assert.deepEqual(recordedEvents(), [
        "source load large",
        "source unload large",
        "destination load small",
        "destination chat small",
      ]);
    },
  );

  await t.test(
    "a pending empty probe cannot release a router's memory during a later swap",
    async (t) => {
      await supervisor.shutdownAll();
      await seedRouter("changing", { bytes: 90 });
      const incoming = await seedRouter("incoming", { bytes: 90 });
      await assertAnswered(await chat("changing", "ping"));
      const instance = getInstance("changing");
      assert.ok(instance);
      await getResidencyHealth(instance, [], "live");
      const direct = async (action: "load" | "unload", model: string) => {
        const result = await requestLlamaModelAction(instance, action, model);
        assert.ok(result.response.ok);
      };
      await direct("unload", "small");
      const snapshot = join(cwd, "changing.snapshot");
      const release = () => rmSync(snapshot, { force: true });
      t.after(release);
      writeFileSync(snapshot, "");
      const pending = getResidencyHealth(instance, [], "live");
      await until(() => recordedEvents().includes("changing empty"));
      await direct("load", "large");
      const swap = getApiProxyPlanPreview({
        mode: "request",
        requestedTargetId: incoming.id,
        forExecution: true,
      });
      await until(
        () => recordedEvents().includes("changing probe large"),
        "the swap must start a fresh model probe while the empty response is pending",
      );
      release();
      await pending;
      const { plan } = await swap;
      assert.equal(plan.actions[0]?.type, "unload-model");
    },
  );

  await t.test(
    "a busy router that already holds a model does not delay a swap beside it",
    async (t) => {
      await supervisor.shutdownAll();
      const busy = await seedRouter("busy-router", { bytes: 60 });
      const beside = await seedRouter("beside", { bytes: 10 });
      await assertAnswered(await chat("busy-router", "ping"));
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
    async (t) => {
      await supervisor.shutdownAll();
      const loading = await seedRouter("loading", { bytes: 20 });
      const waiting = await seedRouter("waiting", { bytes: 20 });
      clearEvents();
      const unavailable = join(cwd, "loading.unavailable");
      const release = () => rmSync(unavailable, { force: true });
      t.after(release);
      writeFileSync(unavailable, "");
      const first = chat("loading", "ping");
      const busy = () => computeDomainCoordinator.busyTargetIds();
      await until(() => Boolean(getInstance("loading")?.pid));
      const canceled = chat("waiting", "ping");
      await until(() => busy().has(waiting.id));
      await cancel("waiting");
      assert.equal((await canceled).status, 499);
      assert.deepEqual([...busy()], [loading.id]);
      assert.doesNotMatch(recordedEvents().join("\n"), / (load|chat) /);
      release();
      await assertAnswered(await first);
      assert.equal(getInstance("waiting")?.pid, null);
    },
  );

  await t.test(
    "a replay may restart beside a router that keeps running without a model",
    async () => {
      await supervisor.shutdownAll();
      await seedRouter("idle-router", { bytes: 60 });
      await seedRouter("replayed", { bytes: 60 });
      await assertAnswered(await chat("idle-router", "ping"));
      const replayed = getInstance("replayed");
      assert.ok(replayed);
      await assert.rejects(
        assertReplayCapacity(replayed),
        /Not enough memory to start/,
      );
      await assertAnswered(await chat("replayed", "ping"));
      assert.ok(getInstance("idle-router")?.pid);
      await assertReplayCapacity(replayed);
    },
  );

  await t.test(
    "a reservation reloads a displaced router model that has no local target",
    async (t) => {
      await supervisor.shutdownAll();
      await seedRouter("replay-router", { bytes: 90 });
      await seedRouter("rival", { bytes: 90 });
      const answered = await delegated("replay-router", "ping", {
        model: "large",
      });
      await assertAnswered(answered);
      await assertAnswered(await chat("rival", "ping"));
      clearEvents();
      const handle = await reserveApiProxyInstances({
        runId: "router",
        label: "replay",
        instanceName: "replay-router",
        model: "large",
        expectedEndAt: null,
        drainTimeoutMs: 5000,
      });
      t.after(() => handle.release());
      assert.deepEqual(recordedEvents(), [
        "rival unload small",
        "replay-router load large",
      ]);
    },
  );

  for (const method of ["cancel", "disconnect"]) {
    await t.test(
      `${method} during an eviction keeps the pool until the eviction ends`,
      async (t) => {
        await supervisor.shutdownAll();
        const evicted = method + "-evicted";
        const evicting = method + "-evicting";
        await seedRouter(evicted, { bytes: 90 });
        const target = await seedRouter(evicting, { bytes: 90 });
        await assertAnswered(await chat(evicted, "ping"));
        clearEvents();
        const unloading = join(cwd, evicted + ".unloading");
        const finishUnload = () => rmSync(unloading, { force: true });
        t.after(finishUnload);
        writeFileSync(unloading, "");
        const controller = new AbortController();
        const request = chat(evicting, "ping", controller.signal);
        await until(() =>
          recordedEvents().includes(evicted + " unloading small"),
        );
        if (method === "cancel") await cancel(evicting);
        else controller.abort();
        const next = chat(evicted, "ping");
        await pause(300);
        assert.deepEqual(
          [...computeDomainCoordinator.busyTargetIds()],
          [target.id],
        );
        finishUnload();
        assert.equal((await request).status, 499);
        await assertAnswered(await next);
        assert.deepEqual(recordedEvents(), [
          evicted + " unloading small",
          evicted + " unload small",
          evicted + " load small",
          evicted + " chat small",
        ]);
      },
    );
    await t.test(
      `${method} while waiting for a router releases the pool without loading a model`,
      async (t) => {
        await supervisor.shutdownAll();
        const target = await seedRouter(method, { bytes: 90 });
        const neighbor = method + "-peer";
        await seedRouter(neighbor, { bytes: 10 });
        clearEvents();
        const unavailable = join(cwd, method + ".unavailable");
        writeFileSync(unavailable, "");
        const controller = new AbortController();
        let status: number | undefined;
        const request = chat(method, "ping", controller.signal).then(
          (response) => {
            status = response.status;
          },
        );
        t.after(async () => {
          rmSync(unavailable, { force: true });
          await request;
        });
        await until(() => recordedEvents().length >= 2);
        assert.ok(computeDomainCoordinator.busyTargetIds().has(target.id));
        if (method === "cancel") {
          await cancel(method);
        } else {
          controller.abort();
        }
        await until(
          () => status !== undefined,
          "cancellation must not wait for the model list",
        );
        assert.equal(status, 499);
        assert.ok(!computeDomainCoordinator.busyTargetIds().has(target.id));
        await assertAnswered(await chat(neighbor, "ping"));
        assert.doesNotMatch(
          recordedEvents().join("\n"),
          new RegExp(method + " (load|chat)"),
        );
      },
    );
  }
});
