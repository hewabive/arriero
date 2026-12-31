import { InstanceCreateSchema, instanceEndpointId } from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { config } from "../config.js";
import { applyConfigFromDisk } from "../config-git/apply.js";
import { hfDeleteBlockers, listLiveProcessArgs } from "../hf/in-use.js";
import {
  createInstance,
  getInstance,
  updateInstance,
} from "../instances/repository.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import {
  restartManagedInstance,
  startManagedInstance,
} from "../process/managed-lifecycle.js";
import { isPidAlive } from "../process/pid.js";
import {
  createProcessRun,
  latestProcessRun,
  updateProcessRun,
} from "../process/runs-repository.js";
import { supervisor } from "../process/supervisor.js";
import { registerOpenAiProxyRoutes } from "../proxy/protocol-routes.js";
import { createApiProxyQuickRoute } from "../proxy/repository.js";
import { unusedPort } from "../test/unused-port.js";
import { registerInstanceActionRoutes } from "./instance-actions.routes.js";
import { registerInstanceRoutes } from "./instances.routes.js";

const server = `
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
process.on("SIGTERM", () => {
  writeFileSync(process.env.RELEASE + ".stopping", "");
  setInterval(() => {
    if (existsSync(process.env.RELEASE)) process.exit(0);
  }, 10);
});
createServer((req, res) => {
  req.resume();
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") return res.end('{"loaded":true}');
  if (req.url === "/v1/models") return res.end('{"data":[{"id":"fixture"}]}');
  res.setHeader("content-type", "text/event-stream");
  res.end('data: {"choices":[{"index":0,"delta":{"content":"ready"},"finish_reason":"stop"}]}\\n\\ndata: [DONE]\\n\\n');
}).listen(Number(process.argv[process.argv.indexOf("--port")+1]), "127.0.0.1");
`;

const app = new Hono();
registerInstanceRoutes(app);
registerInstanceActionRoutes(app);
registerOpenAiProxyRoutes(app, "/v1");
let binaryPathRefId: string;

before(async () => {
  writeFileSync(join(config.dataDir, "server.mjs"), server);
  writeFileSync(
    join(config.enginesDir, "fixture.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "fixture",
      name: "Fixture",
      launch: { prefix: ["server.mjs"] },
      inputs: [{ role: "weights", label: "Weights" }],
      concurrencyLimit: 1,
      shutdown: { gracePeriodSeconds: 6 },
      health: { readyField: "loaded", startupTimeoutSeconds: 15 },
    }),
  );
  assert.ok((await applyConfigFromDisk()).applied);
  binaryPathRefId = createPathCatalogEntry({
    name: "fixture-node",
    kind: "binary",
    engineKind: "openai-server",
    path: process.execPath,
  }).id;
});

async function fixture(t: TestContext, name: string) {
  const weight = join(config.dataDir, name + ".gguf");
  writeFileSync(weight, "synthetic");
  const marker = join(config.dataDir, name + ".release");
  const release = () => writeFileSync(marker, "");
  t.after(async () => {
    release();
    await supervisor.shutdownAll();
  });
  const instance = createInstance(
    InstanceCreateSchema.parse({
      name,
      kind: "openai-server",
      cwd: config.dataDir,
      binaryPathRefId,
      args: { "--host": "127.0.0.1", "--port": await unusedPort() },
      env: { RELEASE: marker },
      engineConfig: {
        type: "openai-server",
        definitionId: "fixture",
        servedModelName: "fixture",
        assets: { weights: [weight] },
      },
    }),
  );
  const url = "/api/instances/" + name;
  const remove = async () => app.request(url, { method: "DELETE" });
  const blockers = () =>
    hfDeleteBlockers(
      { dir: config.dataDir, paths: [name + ".gguf"] },
      listLiveProcessArgs(),
    );
  const stopping = async () => {
    const file = marker + ".stopping";
    for (let i = 0; i < 200 && !existsSync(file); i++) await pause(10);
    assert.ok(existsSync(file), "server did not receive SIGTERM");
  };
  return { instance, url, weight, remove, release, stopping, blockers };
}

async function serving(t: TestContext, name: string) {
  const setup = await fixture(t, name);
  createApiProxyQuickRoute({
    targetName: name,
    modelId: name,
    endpointId: instanceEndpointId(name),
    model: null,
  });
  const chat = async () =>
    app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: name,
        messages: [{ role: "user", content: "ping" }],
        stream: false,
      }),
      signal: AbortSignal.timeout(15000),
    });
  const reply = await chat();
  assert.equal(reply.status, 200, await reply.text());
  const state = supervisor.getState(name);
  assert.ok(state?.pid && state.rawLogPath && state.logPath);
  const { pid, rawLogPath, logPath } = state;
  const run = latestProcessRun(name);
  assert.ok(run);
  assert.deepEqual(setup.blockers(), [name]);
  const assertProtected = () => {
    assert.ok(isPidAlive(pid));
    assert.equal(getInstance(name)?.status, "stopping");
    assert.equal(latestProcessRun(name)?.id, run.id);
    assert.equal(latestProcessRun(name)?.stopReason, "delete");
    assert.ok(existsSync(rawLogPath) && existsSync(logPath));
    assert.deepEqual(setup.blockers(), [name]);
  };
  return { ...setup, chat, pid, rawLogPath, logPath, assertProtected };
}

test("DELETE preserves a stopping server's assets and logs until exit", async (t) => {
  const name = "delayed";
  const server = await serving(t, name);
  const removing = server.remove();
  await server.stopping();
  server.assertProtected();
  for (const action of ["start", "restart"]) {
    const response = await app.request(server.url + "/" + action, {
      method: "POST",
    });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /being deleted/);
  }
  assert.equal((await server.remove()).status, 409);
  server.assertProtected();
  server.release();
  assert.equal((await removing).status, 200);
  assert.equal(isPidAlive(server.pid), false);
  assert.equal(getInstance(name), null);
  assert.equal(latestProcessRun(name), null);
  assert.equal(supervisor.getState(name), undefined);
  assert.deepEqual(server.blockers(), []);
  assert.ok(existsSync(server.weight));
  assert.ok(!existsSync(server.rawLogPath) && !existsSync(server.logPath));
  assert.equal((await server.remove()).status, 404);
  await assert.rejects(
    startManagedInstance(server.instance),
    /instance not found/,
  );
});

test("a DELETE timeout keeps the live run protected and permits retry", async (t) => {
  const name = "timeout";
  const server = await serving(t, name);
  const wait = supervisor.waitForExit.bind(supervisor);
  const deadline = t.mock.method(supervisor, "waitForExit", (id: string) =>
    wait(id, 20),
  );
  const response = await server.remove();
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Timed out stopping/);
  assert.deepEqual(deadline.mock.calls[0]?.arguments, [name, 8500]);
  deadline.mock.restore();
  await server.stopping();
  server.assertProtected();
  server.release();
  assert.equal((await server.remove()).status, 200);
  assert.equal(isPidAlive(server.pid), false);
  assert.equal(latestProcessRun(name), null);
});

test("proxy autostart cannot replace an exited child during DELETE", async (t) => {
  const name = "replacement";
  const server = await serving(t, name);
  const wait = supervisor.waitForExit.bind(supervisor);
  let resume!: () => void;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  t.mock.method(
    supervisor,
    "waitForExit",
    async (id: string, timeoutMs?: number) => {
      const exited = await wait(id, timeoutMs);
      await hold;
      return exited;
    },
  );
  server.release();
  const removing = server.remove();
  try {
    assert.ok(await wait(name));
    assert.equal(supervisor.getState(name)?.exitCode, 0);
    assert.match(readFileSync(server.logPath, "utf8"), /EXIT code=0/);
    const reply = await server.chat();
    assert.equal(reply.status, 502);
    assert.match(await reply.text(), /being deleted/);
    assert.equal(getInstance(name)?.status, "exited");
  } finally {
    resume();
  }
  assert.equal((await removing).status, 200);
  assert.equal(supervisor.getState(name), undefined);
  assert.ok(!existsSync(server.rawLogPath) && !existsSync(server.logPath));
});

for (const stage of ["preflight", "spawn"]) {
  test("DELETE conflicts with an in-flight " + stage, async (t) => {
    const { instance, remove, release } = await fixture(t, stage);
    const launch =
      stage === "preflight"
        ? startManagedInstance(instance)
        : supervisor.start(instance);
    const [response, state] = await Promise.all([remove(), launch]);
    assert.equal(response.status, 409);
    assert.ok(state.pid && isPidAlive(state.pid));
    assert.equal(getInstance(instance.name)?.pid, state.pid);
    release();
    assert.equal((await remove()).status, 200);
    assert.equal(isPidAlive(state.pid), false);
  });
}

test("DELETE preserves an instance edited during shutdown", async (t) => {
  const name = "edited";
  const server = await serving(t, name);
  const removing = server.remove();
  await server.stopping();
  updateInstance(name, { env: { EDITED: "yes" } });
  server.release();
  const response = await removing;
  assert.equal(response.status, 409);
  assert.match(await response.text(), /changed during deletion/);
  assert.equal(getInstance(name)?.env.EDITED, "yes");
  assert.equal(latestProcessRun(name)?.exitCode, "0");
  assert.ok(existsSync(server.rawLogPath) && existsSync(server.logPath));
  assert.equal((await server.remove()).status, 200);
});

test("DELETE cannot interrupt the stop phase of a restart", async (t) => {
  const server = await serving(t, "restarting");
  const restart = restartManagedInstance(server.instance);
  await server.stopping();
  const response = await server.remove();
  server.release();
  const state = await restart;
  assert.equal(response.status, 409);
  assert.ok(state.pid && state.pid !== server.pid);
  assert.equal(getInstance(server.instance.name)?.pid, state.pid);
  assert.equal((await server.remove()).status, 200);
  assert.equal(isPidAlive(state.pid), false);
});

test("DELETE retains a live unmanaged run while stopping and still handles stale PIDs", async (t) => {
  const name = "unmanaged";
  const { remove } = await fixture(t, name);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"]);
  t.after(() => {
    child.kill("SIGKILL");
  });
  assert.ok(child.pid);
  const id = createProcessRun({
    instanceId: name,
    pid: child.pid,
    status: "stopping",
    startedAt: new Date().toISOString(),
    logPath: join(config.logsDir, "unmanaged.log"),
    rawLogPath: null,
  });
  assert.equal((await remove()).status, 409);
  assert.equal(latestProcessRun(name)?.id, id);
  assert.ok(isPidAlive(child.pid));
  updateProcessRun(id, { status: "stale" });
  assert.equal((await remove()).status, 200);
  assert.equal(isPidAlive(child.pid), false);
  assert.equal(latestProcessRun(name), null);
});
