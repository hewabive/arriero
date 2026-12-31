import {
  EngineDefinitionSchema,
  InstanceSchema,
  engineDescriptor,
  hasEngineeringHelp,
  instanceEndpointId,
  type Instance,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";

import {
  benchmarkEndpoint,
  resolveEndpointModel,
} from "../benchmark/run-support.js";
import { config } from "../config.js";
import { validateConfigBlob } from "../config-git/validation.js";
import {
  definitionProblem,
  listEngineDefinitions,
} from "../instances/engine-definitions.js";
import { hfDeleteBlockers, listLiveProcessArgs } from "../hf/in-use.js";
import { getInstance } from "../instances/repository.js";
import { assessmentEngine } from "../memory-assessment/engines.js";
import { contextFromInstance } from "../memory-estimate/service.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { computeDomainCoordinator } from "../proxy/domain-coordinator.js";
import { executeApiProxyModelSubRequest } from "../proxy/fusion.js";
import { changeModel, changeSlot } from "../proxy/engine-lifecycle.js";
import { apiProxyInflight } from "../proxy/inflight.js";
import { registerOpenAiProxyRoutes } from "../proxy/protocol-routes.js";
import { createApiProxyQuickRoute } from "../proxy/repository.js";
import { registerConfigRoutes } from "../routes/config.routes.js";
import { registerInstanceRoutes } from "../routes/instances.routes.js";
import { unusedPort } from "../test/unused-port.js";
import { getInstanceHealthSummary } from "./health-summary.js";
import {
  buildLaunchSnapshot,
  hasLaunchSnapshotDrift,
  parseLaunchSnapshot,
  serializeLaunchSnapshot,
} from "./launch-snapshot.js";
import { validateInstancePreflight } from "./preflight.js";
import { residentMemory } from "./runtime-endpoint.js";
import { managedProcessEnvironment, supervisor } from "./supervisor.js";

const profile = {
  schemaVersion: 1,
  id: "fixture",
  name: "Fixture",
  concurrencyLimit: 1,
  inputs: [{ role: "weights", label: "Weights", required: false }],
  launch: { prefix: ["server.mjs"] },
  http: { hostFlag: "--bind", portFlag: "--listen" },
  model: { source: "config-file", argument: "--config" },
  health: { path: "/status", readyField: "engine.ready" },
  options: [
    {
      type: "integer",
      key: "--parallel",
      label: "Parallel",
      min: 1,
      default: 2,
    },
    { type: "flag", key: "--verbose", label: "Verbose", default: true },
  ],
};

test("a server definition cannot shadow managed flags, escape the endpoint or set unusable defaults", () => {
  assert.equal(hasEngineeringHelp("openai-server"), false);
  const descriptor = engineDescriptor("openai-server");
  assert.equal(descriptor.preflight.argumentCatalogParser, "none");
  assert.equal(descriptor.proxy.modelLoadUnload, false);
  assert.equal(descriptor.proxy.slotSave, false);
  assert.equal(descriptor.assessment.measuredBaseline, true);
  for (const change of [
    { schemaVersion: 2 },
    { id: "../escape" },
    { adapter: "llama-server" },
    { inputs: [profile.inputs[0], profile.inputs[0]] },
    { inputs: [{ ...profile.inputs[0], argument: "--config" }] },
    { shell: true },
    { http: { portFlag: "--host" } },
    { health: { path: "//other.host/" } },
    { health: { readyValue: true } },
    { shutdown: { gracePeriodSeconds: 0 } },
    { shutdown: { gracePeriodSeconds: 1.5 } },
    { shutdown: { gracePeriodSeconds: 301 } },
    { shutdown: { gracePeriodSeconds: 60, url: "http://other.host" } },
    { launch: { prefix: ["--listen=42"] } },
    { model: { source: "argument", argument: "--bind" } },
    { options: [{ ...profile.options[0], default: 0 }] },
    {
      options: [
        {
          type: "select",
          label: "Mode",
          key: "--mode",
          values: ["one"],
          default: "two",
        },
      ],
    },
  ])
    assert.equal(
      EngineDefinitionSchema.safeParse({ ...profile, ...change }).success,
      false,
      JSON.stringify(change),
    );
  assert.equal(
    validateConfigBlob("engines/fixture.json", JSON.stringify(profile)).length,
    0,
  );
  assert.ok(
    validateConfigBlob("engines/other.json", JSON.stringify(profile)).length,
  );
  assert.ok(
    validateConfigBlob(
      "engines/generic.json",
      JSON.stringify({ ...profile, id: "generic" }),
    ).length,
  );
});

function fixture(): Instance {
  return InstanceSchema.parse({
    name: "configured",
    kind: "openai-server",
    binaryPath: process.execPath,
    binaryPathRefId: "bin",
    cwd: config.dataDir,
    engineConfig: { type: "openai-server", definitionId: "generic" },
    positionalArgs: ["--script", "two words"],
    status: "stopped",
    pid: null,
  });
}

test("the built-in server launches without a catalog and rejects unsupported actions", async () => {
  const instance = fixture();
  const launch = buildLaunchSnapshot(instance);
  assert.deepEqual(launch.cliArgs, [
    "--script",
    "two words",
    "--host",
    "127.0.0.1",
    "--port",
    "8000",
  ]);
  assert.deepEqual(
    parseLaunchSnapshot(serializeLaunchSnapshot(launch)),
    launch,
  );
  assert.equal(
    InstanceSchema.safeParse({ ...instance, kind: "llama-server" }).success,
    false,
  );
  assert.equal(
    InstanceSchema.safeParse({ ...instance, engineConfig: undefined }).success,
    false,
  );
  assert.ok(definitionProblem({ ...instance, args: { "--host": "0.0.0.0" } }));
  assert.ok(
    definitionProblem({ ...instance, positionalArgs: ["--port=7000"] }),
  );
  const unknown = fixture();
  unknown.engineConfig = { type: "openai-server", definitionId: "missing" };
  assert.equal((await validateInstancePreflight(unknown)).ok, false);
  assert.equal(hasLaunchSnapshotDrift(unknown, launch), true);
  assert.throws(() => buildLaunchSnapshot(unknown));
  await assert.rejects(
    changeSlot(instance, "save", 0, "target"),
    /does not support/,
  );
  await assert.rejects(
    changeModel(instance, "load", "model"),
    /does not support/,
  );
});

test("only configured servers restrict inherited credentials and retain explicit overrides", () => {
  const parent = {
    PATH: "/bin",
    HF_TOKEN: "private",
    ARRIERO_AUTH_SECRET: "manager",
    CUDA_VISIBLE_DEVICES: "0",
    LC_ALL: "C",
  };
  const instance = fixture();
  instance.env = { CUDA_VISIBLE_DEVICES: "2", CUSTOM: "yes" };
  assert.deepEqual(managedProcessEnvironment(instance, parent), {
    PATH: "/bin",
    CUDA_VISIBLE_DEVICES: "2",
    LC_ALL: "C",
    CUSTOM: "yes",
  });
  assert.equal(
    managedProcessEnvironment({ ...instance, kind: "llama-server" }, parent)
      .HF_TOKEN,
    "private",
  );
});

const fixtureScript = `
import {createServer} from "node:http";
import {appendFileSync,existsSync} from "node:fs";
import {setTimeout as pause} from "node:timers/promises";
let active = 0;
const value=key=>process.argv[process.argv.indexOf(key)+1];
let checks=0;
process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),150));
createServer(async(req,res)=>{
  res.setHeader("content-type","application/json");
  if(req.url==="/status") return res.end(JSON.stringify({engine:{ready:++checks>1}}));
  if(req.url==="/v1/models") return res.end('{"data":[{"id":"other"}]}');
  if(req.url!=="/v1/chat/completions"||checks<2){res.statusCode=503;return res.end("{}");}
  let body="";
  for await(const chunk of req)body+=chunk;
  const {model,messages}=JSON.parse(body);
  const prompt = messages[0].content;
  if (prompt.startsWith("queue-")) {
    active++;
    res.on("finish",()=>active--);
    appendFileSync("queue.log",prompt+" "+active+"\\n");
    while(prompt==="queue-first" && !existsSync("queue.release")) await pause(10);
  }
  res.setHeader("content-type","text/event-stream");
  const event={id:"chatcmpl-test",object:"chat.completion.chunk",created:1,model,choices:[{index:0,delta:{role:"assistant",content:"echo "+model+" "+prompt},finish_reason:null}]};
  res.write("data: "+JSON.stringify(event)+"\\n\\n");
  event.choices=[{index:0,delta:{},finish_reason:"stop"}];
  res.end("data: "+JSON.stringify(event)+"\\n\\ndata: [DONE]\\n\\n");
}).listen(Number(value("--listen")),value("--bind"));
`;

test(
  "reload, preflight, proxy autostart, readiness and drift share the managed launch contract",
  { timeout: 30000 },
  async (t) => {
    t.after(async () => {
      await supervisor.shutdownAll(500);
    });
    const app = new Hono();
    registerInstanceRoutes(app);
    registerConfigRoutes(app);
    registerOpenAiProxyRoutes(app, "/v1");
    const post = (path: string, body: unknown = {}) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(16000),
      });
    const port = await unusedPort();
    const path = join(config.enginesDir, "fixture.json");
    const configFile = join(config.dataDir, "model.json");
    const configured = {
      ...profile,
      http: { ...profile.http, defaultPort: port },
      shutdown: { gracePeriodSeconds: 2 },
    };
    assert.equal(listEngineDefinitions().length, 1);
    writeFileSync(path, JSON.stringify(configured));
    assert.equal(listEngineDefinitions().length, 1);
    assert.equal((await post("/api/config/reload")).status, 200);
    assert.equal(listEngineDefinitions().length, 2);
    writeFileSync(join(config.dataDir, "server.mjs"), fixtureScript);
    const binaryPathRefId = createPathCatalogEntry({
      name: "node",
      path: process.execPath,
      kind: "binary",
      engineKind: "openai-server",
    }).id;
    const input = {
      name: "configured",
      kind: "openai-server",
      binaryPathRefId,
      cwd: config.dataDir,
      engineConfig: {
        type: "openai-server",
        definitionId: "fixture",
        model: "model.json",
        assets: { weights: ["weights.gguf"] },
        servedModelName: "from-snapshot",
      },
      args: { "--verbose": false },
    };
    for (const args of [
      { "--parallel": 0 },
      { "--config": "duplicate" },
      { "--bind": "other" },
    ]) {
      assert.equal(
        (await post("/api/instances", { ...input, args })).status,
        400,
      );
    }
    assert.equal((await post("/api/instances", input)).status, 201);
    const instance = getInstance(input.name);
    assert.ok(instance);
    assert.equal(instance.args["--port"], port);
    assert.equal((await validateInstancePreflight(instance)).ok, false);
    writeFileSync(configFile, "{}");
    const missing = await validateInstancePreflight(instance);
    assert.ok(
      missing.issues.some(
        (i) => i.field === "engineConfig.assets.weights" && i.level === "error",
      ),
    );
    writeFileSync(join(config.dataDir, "weights.gguf"), "fixture");
    assert.equal((await validateInstancePreflight(instance)).ok, true);
    const launch = buildLaunchSnapshot(instance);
    assert.equal(
      parseLaunchSnapshot(serializeLaunchSnapshot(launch))?.configured?.shutdown
        ?.gracePeriodSeconds,
      2,
    );
    assert.deepEqual(launch.cliArgs, [
      "server.mjs",
      "--config",
      "model.json",
      "--parallel",
      "2",
      "--bind",
      "127.0.0.1",
      "--listen",
      String(port),
    ]);
    assert.equal(hasLaunchSnapshotDrift(instance, launch), false);
    writeFileSync(configFile, '{"changed":true}');
    assert.equal(hasLaunchSnapshotDrift(instance, launch), true);
    const engine = assessmentEngine(instance.kind);
    assert.ok(engine);
    const before = engine.buildFingerprint(contextFromInstance(instance));
    const route = createApiProxyQuickRoute({
      targetName: "managed",
      endpointId: instanceEndpointId(instance.name),
      model: null,
      modelId: "public",
    });
    const chat = (stream: boolean) =>
      post("/v1/chat/completions", {
        model: "public",
        messages: [{ role: "user", content: "ping" }],
        stream,
      });
    const first = await chat(false);
    const reply = await first.text();
    assert.equal(first.status, 200, reply);
    assert.match(reply, /echo from-snapshot/);
    assert.equal((await getInstanceHealthSummary(instance)).configuredLimit, 1);
    const firstPid = getInstance(input.name)?.pid;
    assert.ok(firstPid);
    supervisor.stop(input.name, "operator");
    const restarted = await chat(true);
    const secondReply = await restarted.text();
    assert.equal(restarted.status, 200, secondReply);
    assert.match(secondReply, /echo from-snapshot/);
    assert.notEqual(getInstance(input.name)?.pid, firstPid);
    const endpoint = benchmarkEndpoint(instance);
    assert.equal(
      await resolveEndpointModel({
        ...endpoint,
        fetchImpl: fetch,
        signal: AbortSignal.timeout(1500),
      }),
      "from-snapshot",
    );
    writeFileSync(path, "{}");
    assert.equal((await post("/api/config/reload")).status, 400);
    assert.equal(listEngineDefinitions().length, 2);
    writeFileSync(
      path,
      JSON.stringify({
        ...configured,
        concurrencyLimit: 3,
        shutdown: undefined,
        http: { ...profile.http, defaultPort: 18526 },
        health: { path: "/changed" },
      }),
    );
    assert.equal((await post("/api/config/reload")).status, 200);
    const update = await app.request("/api/instances/" + input.name, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        engineConfig: {
          ...input.engineConfig,
          assets: {},
          servedModelName: "next-model",
        },
      }),
    });
    assert.equal(update.status, 200);
    const edited = getInstance(input.name);
    assert.ok(edited);
    const after = engine.buildFingerprint(contextFromInstance(edited));
    assert.notEqual(before.digest, after.digest);
    const summary = await getInstanceHealthSummary(edited);
    assert.equal(summary.configDrift, true);
    assert.equal(summary.configuredLimit, 1);
    assert.equal(summary.probe.health.url, `http://127.0.0.1:${port}/status`);
    assert.equal(summary.probe.health.ok, true);
    assert.deepEqual(
      residentMemory({ ...edited, memory: [{ poolId: "host", bytes: 99 }] }),
      [],
    );
    assert.deepEqual(
      hfDeleteBlockers(
        { dir: config.dataDir, paths: ["weights.gguf"] },
        listLiveProcessArgs(),
      ),
      [input.name],
    );
    const alias = createApiProxyQuickRoute({
      targetName: "alias",
      endpointId: instanceEndpointId(instance.name),
      model: null,
      modelId: "alias",
    });
    let onEnter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      onEnter = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fusion = executeApiProxyModelSubRequest({
      targetId: alias.target.id,
      model: alias.model,
      operation: {
        protocol: "openai",
        endpoint: "chat.completions",
        routePath: "/v1/chat/completions",
        transport: "http-json",
      },
      body: { model: "alias", messages: [{ role: "user", content: "hi" }] },
      fetchImpl: async (url, init) => {
        onEnter();
        await held;
        return fetch(url, init);
      },
    });
    await Promise.race([
      entered,
      fusion.then((result) => assert.fail(JSON.stringify(result))),
    ]);
    const waiting = chat(false);
    try {
      for (
        let i = 0;
        i < 200 &&
        !computeDomainCoordinator.wantedTargetIds().has(route.target.id);
        i++
      )
        await pause(10);
      assert.ok(
        computeDomainCoordinator.wantedTargetIds().has(route.target.id),
      );
      assert.deepEqual(
        [...computeDomainCoordinator.busyTargetIds()],
        [alias.target.id],
      );
      assert.ok(apiProxyInflight.activeTargetIds().has(alias.target.id));
    } finally {
      release();
    }
    assert.equal((await fusion).ok, true);
    assert.equal(
      apiProxyInflight.activeTargetIds().has(alias.target.id),
      false,
    );
    const stream = await waiting;
    assert.match(await stream.text(), /echo from-snapshot/);
    await t.test(
      "queued cancellation never reaches a single-slot backend across aliases",
      async () => {
        const arrivals = join(config.dataDir, "queue.log");
        const request = (
          model: string,
          content: string,
          signal?: AbortSignal,
        ) =>
          app.request("/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: signal ?? AbortSignal.timeout(10_000),
            body: JSON.stringify({
              model,
              stream: false,
              messages: [{ role: "user", content }],
            }),
          });
        async function until(condition: () => boolean) {
          const deadline = performance.now() + 4000;
          while (!condition() && performance.now() < deadline) await pause(10);
          assert.ok(condition());
        }
        const first = request("public", "queue-first");
        const queued = () =>
          computeDomainCoordinator.wantedTargetIds().has(alias.target.id);
        let last;
        try {
          await until(() => existsSync(arrivals));
          const abort = new AbortController();
          const canceled = request("alias", "queue-canceled", abort.signal);
          await until(queued);
          assert.ok(
            !computeDomainCoordinator.busyTargetIds().has(alias.target.id),
          );
          abort.abort();
          const response = await canceled;
          assert.equal(response.status, 503);
          assert.match(await response.text(), /aborted while queued/);
          assert.ok(!queued());
          last = request("alias", "queue-last");
          await until(queued);
          assert.equal(readFileSync(arrivals, "utf8"), "queue-first 1\n");
        } finally {
          writeFileSync(join(config.dataDir, "queue.release"), "");
        }
        assert.match(await (await first).text(), /from-snapshot queue-first/);
        assert.match(await (await last).text(), /from-snapshot queue-last/);
        assert.equal(
          readFileSync(arrivals, "utf8"),
          "queue-first 1\nqueue-last 1\n",
        );
      },
    );
    const stopped = await supervisor.shutdownAll(20);
    assert.equal(stopped.stopped, 1);
    assert.equal(stopped.forced, 0);
    if (process.platform !== "win32")
      assert.equal(supervisor.getState(instance.name)?.exitCode, 0);
  },
);

test("another server uses positional or named models without changing its adapter", async () => {
  const app = new Hono();
  registerConfigRoutes(app);
  for (const model of [
    { source: "positional" },
    { source: "argument", argument: "-m" },
  ]) {
    const definition = {
      schemaVersion: 1,
      id: "alternative",
      name: "Alternative",
      model,
      launch: { prefix: ["serve"], arguments: "flag-map" },
      options: [
        {
          type: "select",
          label: "Mode",
          key: "--mode",
          values: ["cpu", "gpu"],
          default: "cpu",
        },
      ],
    };
    writeFileSync(
      join(config.enginesDir, "alternative.json"),
      JSON.stringify(definition),
    );
    assert.equal(
      (await app.request("/api/config/reload", { method: "POST" })).status,
      200,
    );
    const instance = fixture();
    instance.engineConfig = {
      type: "openai-server",
      definitionId: definition.id,
      model: "org/model",
    };
    instance.positionalArgs = [];
    instance.args = { "--devices": ["0", "2"], "--mode": null };
    const launch = buildLaunchSnapshot(instance);
    assert.deepEqual(launch.cliArgs, [
      "serve",
      ...(model.source === "positional" ? ["org/model"] : []),
      "--devices",
      "0,2",
      ...(model.argument ? [model.argument, "org/model"] : []),
      "--host",
      "127.0.0.1",
      "--port",
      "8000",
    ]);
  }
});

test("PolyStrata native and tokenizer inputs affect memory identity without changing argv", async (t) => {
  writeFileSync(
    join(config.enginesDir, "polystrata.json"),
    readFileSync(
      join(config.releaseRoot, "docs/examples/engines/polystrata.json"),
    ),
  );
  const app = new Hono();
  registerConfigRoutes(app);
  const response = await app.request("/api/config/reload", { method: "POST" });
  assert.equal(response.status, 200, await response.text());
  const instance = fixture();
  instance.positionalArgs = [];
  instance.engineConfig = {
    type: "openai-server",
    definitionId: "polystrata",
    model: "resident.json",
  };
  writeFileSync(join(config.dataDir, "resident.json"), "{}");
  const base = buildLaunchSnapshot(instance);
  const native = join(config.dataDir, "strata-poly");
  const tokenizer = join(config.dataDir, "tokenizer");
  mkdirSync(tokenizer);
  const vocab = join(tokenizer, "vocab.json");
  writeFileSync(native, "build");
  writeFileSync(vocab, "{}");
  instance.engineConfig.assets = { native: [native], tokenizer: [tokenizer] };
  const tracked = buildLaunchSnapshot(instance);
  assert.deepEqual(tracked.cliArgs, base.cliArgs);
  assert.deepEqual(tracked.configured?.shutdown, { gracePeriodSeconds: 60 });
  const engine = assessmentEngine(instance.kind);
  assert.ok(engine);
  const current = () => engine.buildFingerprint(contextFromInstance(instance));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const original = current();
  writeFileSync(native, "another build");
  now += 11_000;
  const rebuilt = current();
  assert.notEqual(original.digest, rebuilt.digest);
  assert.equal(hasLaunchSnapshotDrift(instance, tracked), true);
  writeFileSync(vocab, '{"new":1}');
  now += 11_000;
  assert.notEqual(rebuilt.digest, current().digest);
});
