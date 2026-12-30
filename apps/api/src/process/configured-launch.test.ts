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
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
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
import { getInstance } from "../instances/repository.js";
import { assessmentEngine } from "../memory-assessment/engines.js";
import { contextFromInstance } from "../memory-estimate/service.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { changeModel, changeSlot } from "../proxy/engine-lifecycle.js";
import { registerOpenAiProxyRoutes } from "../proxy/protocol-routes.js";
import { createApiProxyQuickRoute } from "../proxy/repository.js";
import { registerConfigRoutes } from "../routes/config.routes.js";
import { registerInstanceRoutes } from "../routes/instances.routes.js";
import { getInstanceHealthSummary } from "./health-summary.js";
import {
  buildLaunchSnapshot,
  hasLaunchSnapshotDrift,
  parseLaunchSnapshot,
  serializeLaunchSnapshot,
} from "./launch-snapshot.js";
import { validateInstancePreflight } from "./preflight.js";
import { supervisor } from "./supervisor.js";

const profile = {
  schemaVersion: 1,
  id: "fixture",
  name: "Fixture",
  concurrencyLimit: 3,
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
    { shell: true },
    { http: { portFlag: "--host" } },
    { health: { path: "//other.host/" } },
    { health: { readyValue: true } },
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

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

const fixtureScript = `
import {createServer} from "node:http";
const value=key=>process.argv[process.argv.indexOf(key)+1];
let checks=0;
createServer(async(req,res)=>{
  res.setHeader("content-type","application/json");
  if(req.url==="/status") return res.end(JSON.stringify({engine:{ready:++checks>1}}));
  if(req.url==="/v1/models") return res.end('{"data":[{"id":"other"}]}');
  if(req.url!=="/v1/chat/completions"||checks<2){res.statusCode=503;return res.end("{}");}
  let body="";
  for await(const chunk of req)body+=chunk;
  const {model}=JSON.parse(body);
  res.setHeader("content-type","text/event-stream");
  const event={id:"chatcmpl-test",object:"chat.completion.chunk",created:1,model,choices:[{index:0,delta:{role:"assistant",content:"echo "+model},finish_reason:null}]};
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
    assert.equal((await validateInstancePreflight(instance)).ok, true);
    const launch = buildLaunchSnapshot(instance);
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
    createApiProxyQuickRoute({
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
    assert.equal((await getInstanceHealthSummary(instance)).configuredLimit, 3);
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
        http: { ...profile.http, defaultPort: 18526 },
        health: { path: "/changed" },
      }),
    );
    assert.equal((await post("/api/config/reload")).status, 200);
    const update = await app.request("/api/instances/" + input.name, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        engineConfig: { ...input.engineConfig, servedModelName: "next-model" },
      }),
    });
    assert.equal(update.status, 200);
    const edited = getInstance(input.name);
    assert.ok(edited);
    const after = engine.buildFingerprint(contextFromInstance(edited));
    assert.notEqual(before.digest, after.digest);
    const summary = await getInstanceHealthSummary(edited);
    assert.equal(summary.configDrift, true);
    assert.equal(summary.configuredLimit, null);
    assert.equal(summary.probe.health.url, `http://127.0.0.1:${port}/status`);
    assert.equal(summary.probe.health.ok, true);
    const stream = await chat(false);
    assert.match(await stream.text(), /echo from-snapshot/);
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
