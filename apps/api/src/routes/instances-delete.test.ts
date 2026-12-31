import {
  InstanceActionErrorSchema,
  InstanceCreateSchema,
  instanceEndpointId,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";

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
  buildLaunchSnapshot,
  serializeLaunchSnapshot,
} from "../process/launch-snapshot.js";
import {
  restartManagedInstance,
  startManagedInstance,
  stopManagedInstance,
} from "../process/managed-lifecycle.js";
import { isPidAlive } from "../process/pid.js";
import { processRunReconciler } from "../process/reconcile.js";
import {
  createProcessRun,
  latestProcessRun,
  updateProcessRun,
} from "../process/runs-repository.js";
import { SupervisedChild } from "../process/supervised-child.js";
import { supervisor } from "../process/supervisor.js";
import { registerOpenAiProxyRoutes } from "../proxy/protocol-routes.js";
import { createApiProxyQuickRoute } from "../proxy/repository.js";
import { linuxProcess, sameLiveProcess } from "../system/linux-process.js";
import { until } from "../test/until.js";
import { unusedPort } from "../test/unused-port.js";
import { registerInstanceActionRoutes } from "./instance-actions.routes.js";
import { registerInstanceRoutes } from "./instances.routes.js";

const worker = `
import { existsSync, writeFileSync, readFileSync } from "node:fs";
const mark = process.env.RELEASE;
process.once("SIGTERM", () => {
  writeFileSync(mark + ".ack", "");
  const timer = setInterval(() => {
    if (!existsSync(mark + ".read")) return;
    clearInterval(timer);
    writeFileSync(mark + ".used", readFileSync(process.env.WEIGHT));
    setInterval(() => {
      if (existsSync(mark + ".done")) {
        console.log("worker drained");
        process.exit(0);
      }
    }, 10);
  }, 10);
});
setTimeout(() => process.exit(1), 30000);
writeFileSync(mark + ".pid", String(process.pid));
process.send("ready");
`;

const server = `
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
if (process.env.WEIGHT) {
  const worker = spawn(process.execPath, ["worker.mjs"], { stdio: ["ignore","inherit","inherit","ipc"] });
  await once(worker, "message");
}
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
  writeFileSync(join(config.dataDir, "worker.mjs"), worker);
  for (const id of ["fixture", "short"]) {
    writeFileSync(
      join(config.enginesDir, id + ".json"),
      JSON.stringify({
        schemaVersion: 1,
        id,
        name: id,
        launch: { prefix: ["server.mjs"] },
        inputs: [{ role: "weights", label: "Weights" }],
        concurrencyLimit: 1,
        shutdown: { gracePeriodSeconds: id === "short" ? 1 : 6 },
        health: { readyField: "loaded", startupTimeoutSeconds: 15 },
      }),
    );
  }
  assert.ok((await applyConfigFromDisk()).applied);
  binaryPathRefId = createPathCatalogEntry({
    name: "fixture-node",
    kind: "binary",
    engineKind: "openai-server",
    path: process.execPath,
  }).id;
});

async function fixture(t: TestContext, name: string, workerGrace?: 1 | 6) {
  const weight = join(config.dataDir, name + ".gguf");
  writeFileSync(weight, "synthetic");
  const marker = join(config.dataDir, name + ".release");
  const release = () => writeFileSync(marker, "");
  t.after(async () => {
    release();
    if (workerGrace) {
      writeFileSync(marker + ".read", "");
      writeFileSync(marker + ".done", "");
    }
    await supervisor.shutdownAll();
  });
  const instance = createInstance(
    InstanceCreateSchema.parse({
      name,
      kind: "openai-server",
      cwd: config.dataDir,
      binaryPathRefId,
      args: { "--host": "127.0.0.1", "--port": await unusedPort() },
      env: { RELEASE: marker, ...(workerGrace ? { WEIGHT: weight } : {}) },
      engineConfig: {
        type: "openai-server",
        definitionId: workerGrace === 1 ? "short" : "fixture",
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
  const stopping = () =>
    until(
      () => existsSync(marker + ".stopping"),
      "server did not receive SIGTERM",
    );
  return { instance, url, weight, remove, release, stopping, blockers, marker };
}

async function serving(t: TestContext, name: string, workerGrace?: 1 | 6) {
  const setup = await fixture(t, name, workerGrace);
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
  const assertProtected = (owner = pid, reason = "delete") => {
    assert.ok(isPidAlive(owner));
    assert.equal(getInstance(name)?.status, "stopping");
    assert.equal(latestProcessRun(name)?.id, run.id);
    assert.equal(latestProcessRun(name)?.stopReason, reason);
    assert.ok(existsSync(rawLogPath) && existsSync(logPath));
    assert.deepEqual(setup.blockers(), [name]);
  };
  return { ...setup, chat, pid, rawLogPath, logPath, assertProtected };
}

test("a restored instance cannot be replaced or deleted before adoption", async (t) => {
  const name = "restored";
  const server = await fixture(t, name);
  const snapshot = buildLaunchSnapshot(server.instance);
  const child = spawn(snapshot.binaryPath, snapshot.cliArgs, {
    cwd: snapshot.cwd,
    env: snapshot.env,
    detached: true,
    stdio: "ignore",
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  assert.ok(child.pid);
  const run = createProcessRun({
    instanceId: name,
    pid: child.pid,
    status: "running",
    startedAt: new Date().toISOString(),
    logPath: join(config.logsDir, name + ".log"),
    rawLogPath: null,
    launchSnapshot: serializeLaunchSnapshot(snapshot),
  });
  assert.equal(processRunReconciler.reconcile([], new Set([name])).deferred, 1);
  const restored = updateInstance(name, {
    args: { ...server.instance.args, "--port": String(await unusedPort()) },
  });
  assert.ok(restored);
  for (const action of ["start", "restart"]) {
    const response = await app.request(server.url + "/" + action, {
      method: "POST",
    });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /reconciliation/);
  }
  assert.equal((await server.remove()).status, 409);
  assert.equal(supervisor.getState(name), undefined);
  assert.equal(latestProcessRun(name)?.id, run);
  assert.deepEqual(server.blockers(), [name]);

  processRunReconciler.settleDeferred([restored]);
  assert.equal(supervisor.getState(name)?.pid, child.pid);
  server.release();
  assert.equal((await server.remove()).status, 200);
  assert.equal(isPidAlive(child.pid), false);
  assert.deepEqual(server.blockers(), []);
});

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

function expireExitWaits(t: TestContext) {
  const wait = SupervisedChild.prototype.waitForExit;
  return t.mock.method(
    SupervisedChild.prototype,
    "waitForExit",
    function (this: SupervisedChild<string>) {
      return wait.call(this, 20);
    },
  );
}

test("a DELETE timeout keeps the live run protected and permits retry", async (t) => {
  const name = "timeout";
  const server = await serving(t, name);
  const deadline = expireExitWaits(t);
  const response = await server.remove();
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Timed out stopping/);
  assert.deepEqual(deadline.mock.calls[0]?.arguments, [8500]);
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

test("a restart timeout is a conflict that force cannot resolve", async (t) => {
  const server = await serving(t, "restart-timeout");
  const deadline = expireExitWaits(t);
  const response = await app.request(server.url + "/restart", {
    method: "POST",
  });
  assert.equal(response.status, 409);
  const body = InstanceActionErrorSchema.parse(await response.json());
  assert.match(body.error, /Timed out stopping .* before restart/);
  assert.equal(body.rpcHolders, undefined);
  deadline.mock.restore();
  await server.stopping();
  server.assertProtected(server.pid, "operator");
  server.release();
  assert.equal((await server.remove()).status, 200);
});

test("stopping a referenced RPC worker names the orchestrators that force would break", async (t) => {
  const llama = createPathCatalogEntry({
    name: "fixture-llama",
    kind: "binary",
    engineKind: "llama-server",
    path: process.execPath,
  });
  const rpc = createPathCatalogEntry({
    name: "fixture-rpc",
    kind: "binary",
    engineKind: "rpc-worker",
    path: process.execPath,
  });
  createInstance(
    InstanceCreateSchema.parse({
      name: "rpc-holder",
      kind: "llama-server",
      binaryPathRefId: llama.id,
      rpcWorkers: [{ nodeId: null, instanceName: "rpc-held" }],
    }),
  );
  createInstance(
    InstanceCreateSchema.parse({
      name: "rpc-held",
      kind: "rpc-worker",
      binaryPathRefId: rpc.id,
    }),
  );
  const run = createProcessRun({
    instanceId: "rpc-holder",
    pid: process.pid,
    status: "running",
    startedAt: new Date().toISOString(),
    logPath: join(config.logsDir, "rpc-holder.log"),
    rawLogPath: null,
  });
  t.after(() => updateProcessRun(run, { pid: null, status: "exited" }));
  for (const action of ["stop", "restart"]) {
    const response = await app.request("/api/instances/rpc-held/" + action, {
      method: "POST",
    });
    assert.equal(response.status, 409);
    const body = InstanceActionErrorSchema.parse(await response.json());
    assert.deepEqual(body.rpcHolders, ["rpc-holder"]);
    assert.match(body.error, /in use by running orchestrator "rpc-holder"/);
  }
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

const linux = { skip: process.platform !== "linux" };

async function withWorker(t: TestContext, name: string, grace: 1 | 6) {
  const server = await serving(t, name, grace);
  const marker = server.marker;
  const worker = linuxProcess(Number(readFileSync(marker + ".pid", "utf8")));
  assert.ok(worker);
  assert.equal(worker.parent, server.pid);
  assert.equal(worker.group, server.pid);
  assert.equal(worker.session, server.pid);
  const waitForWorker = async (reason = "delete") => {
    await server.stopping();
    server.release();
    await until(() => !isPidAlive(server.pid) && existsSync(marker + ".ack"));
    server.assertProtected(worker.pid, reason);
    writeFileSync(marker + ".read", "");
    await until(
      () =>
        existsSync(marker + ".used") &&
        readFileSync(marker + ".used", "utf8").length > 0,
    );
    assert.equal(readFileSync(marker + ".used", "utf8"), "synthetic");
    server.assertProtected(worker.pid, reason);
    assert.ok(latestProcessRun(name)?.shutdownTree);
  };
  const finish = () => writeFileSync(marker + ".done", "");
  return { ...server, worker, waitForWorker, finish };
}

test(
  "DELETE keeps the launch and logs while an orphaned worker reads its weight",
  linux,
  async (t) => {
    const server = await withWorker(t, "drain", 6);
    const removing = server.remove();
    await server.waitForWorker();
    assert.equal(
      (await app.request(server.url + "/start", { method: "POST" })).status,
      409,
    );
    server.finish();
    assert.equal((await removing).status, 200);
    assert.equal(sameLiveProcess(server.worker), false);
    assert.equal(latestProcessRun("drain"), null);
    assert.deepEqual(server.blockers(), []);
    assert.ok(!existsSync(server.rawLogPath) && !existsSync(server.logPath));
  },
);

test(
  "DELETE keeps protection beyond the deadline on failed escalation and retries",
  linux,
  async (t) => {
    const server = await withWorker(t, "retry-tree", 1);
    const kill = process.kill.bind(process);
    let attempts = 0;
    const signals = t.mock.method(
      process,
      "kill",
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -server.pid && signal === "SIGKILL") {
          attempts++;
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        }
        return kill(pid, signal);
      },
    );
    const removing = server.remove();
    await server.waitForWorker();
    assert.equal((await removing).status, 409);
    assert.ok(attempts > 0);
    server.assertProtected(server.worker.pid);
    signals.mock.restore();
    assert.equal((await server.remove()).status, 200);
    assert.equal(sameLiveProcess(server.worker), false);
    assert.deepEqual(server.blockers(), []);
  },
);

test(
  "ordinary stop preserves the parent exit code and drains the worker log",
  linux,
  async (t) => {
    const name = "worker-stop";
    const server = await withWorker(t, name, 6);
    const stopping = stopManagedInstance(name, {
      reason: "operator",
      waitForExit: true,
    });
    await server.waitForWorker("operator");
    server.finish();
    const state = await stopping;
    assert.equal(state.exitCode, 0);
    assert.equal(state.escalated, false);
    assert.equal(sameLiveProcess(server.worker), false);
    assert.equal(latestProcessRun(name)?.shutdownTree, null);
    assert.match(readFileSync(server.logPath, "utf8"), /worker drained/);
    assert.deepEqual(server.blockers(), []);
    assert.equal((await server.remove()).status, 200);
  },
);

test("restart waits for the entire previous tree", linux, async (t) => {
  const server = await withWorker(t, "worker-restart", 6);
  const restarting = restartManagedInstance(server.instance);
  await server.waitForWorker("operator");
  server.finish();
  const state = await restarting;
  assert.ok(state.pid && state.pid !== server.pid);
  assert.equal(sameLiveProcess(server.worker), false);
  assert.equal((await server.remove()).status, 200);
});

test(
  "DELETE enforces the launch grace period after the group leader exits",
  linux,
  async (t) => {
    const name = "worker-deadline";
    const server = await withWorker(t, name, 1);
    const start = performance.now();
    const removing = server.remove();
    await server.waitForWorker();
    assert.equal((await removing).status, 200);
    assert.ok(performance.now() - start >= 900);
    assert.equal(sameLiveProcess(server.worker), false);
    assert.equal(latestProcessRun(name), null);
    assert.equal(getInstance(name), null);
    assert.deepEqual(server.blockers(), []);
  },
);
