import {
  InstanceArgsSchema,
  InstanceCreateSchema,
  InstanceEnvSchema,
  OpenAiEngineConfigSchema,
  instanceEndpointId,
} from "@arriero/core";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";

import { config } from "../config.js";
import { applyConfigFromDisk } from "../config-git/apply.js";
import {
  modelRecordsFromProbe,
  requestJsonProbe,
} from "../instances/endpoint.js";
import { StoredEngineDefinitionSchema } from "../instances/engine-definitions.js";
import { createInstance } from "../instances/repository.js";
import { nvidiaTelemetry } from "../nvidia/telemetry.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { probeConfiguredHealth } from "../process/engine-probe.js";
import {
  startManagedInstance,
  stopManagedInstance,
} from "../process/managed-lifecycle.js";
import { isPidAlive } from "../process/pid.js";
import { getRuntimeMemoryObservation } from "../process/runtime-memory.js";
import { supervisor } from "../process/supervisor.js";
import { registerOpenAiProxyRoutes } from "../proxy/protocol-routes.js";
import { createApiProxyQuickRoute } from "../proxy/repository.js";
import { linuxProcess, sameLiveProcess } from "../system/linux-process.js";
import { unusedPort } from "../test/unused-port.js";
import { createChatClient, qualifyChat } from "./chat.js";

const name = "qualification";
const path = z.string().min(1);
const specSchema = z.strictObject({
  definition: path,
  version: path,
  nativeVersion: path.optional(),
  binary: path,
  cwd: path,
  engineConfig: OpenAiEngineConfigSchema.omit({
    type: true,
    definitionId: true,
  }).default({}),
  args: InstanceArgsSchema.default({}),
  positionalArgs: z.array(z.string()).optional(),
  env: InstanceEnvSchema.default({}),
  reasoningEffort: z.string().optional(),
});

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

async function configure(file: string) {
  if (!process.env.ARRIERO_TEST_ROOT)
    throw new Error("Qualification requires an isolated runtime");
  const spec = specSchema.parse(readJson(file));
  const dir = dirname(file);
  const definition = StoredEngineDefinitionSchema.parse(
    readJson(resolve(dir, spec.definition)),
  );
  writeFileSync(
    join(config.enginesDir, definition.id + ".json"),
    JSON.stringify(definition),
    { flag: "wx" },
  );
  const applied = await applyConfigFromDisk();
  if (!applied.applied) throw new Error(JSON.stringify(applied.issues));
  const ref = createPathCatalogEntry({
    kind: "binary",
    engineKind: "openai-server",
    name,
    path: resolve(dir, spec.binary),
  });
  const port = await unusedPort();
  const instance = createInstance(
    InstanceCreateSchema.parse({
      name,
      kind: "openai-server",
      binaryPathRefId: ref.id,
      cwd: resolve(dir, spec.cwd),
      scheduling: { evictionPolicy: "never" },
      engineConfig: {
        ...spec.engineConfig,
        type: "openai-server",
        definitionId: definition.id,
      },
      args: { ...spec.args, "--host": "127.0.0.1", "--port": port },
      env: spec.env,
      positionalArgs: spec.positionalArgs,
    }),
  );
  return { spec, definition, instance, url: "http://127.0.0.1:" + port };
}

async function observeMemory() {
  return getRuntimeMemoryObservation({
    runtime: supervisor.getState(name),
    kind: "openai-server",
    lines: [],
  });
}

async function stopAndCheck(pids: number[]) {
  const start = performance.now();
  const identities =
    process.platform === "linux"
      ? [...new Set(pids)].map(linuxProcess).filter((entry) => entry !== null)
      : null;
  const anyAlive = () =>
    identities ? identities.some(sameLiveProcess) : pids.some(isPidAlive);
  const state = await stopManagedInstance(name, {
    reason: "operator",
    waitForExit: true,
  });
  for (let attempt = 0; attempt < 30 && anyAlive(); attempt++) await pause(100);
  const cleanedUp = !anyAlive();
  return {
    ms: Math.round(performance.now() - start),
    cleanedUp,
    exitCode: state.exitCode,
    signal: state.exitSignal ?? null,
    escalated: state.escalated ?? null,
    graceful:
      state.status === "exited" &&
      state.exitCode === 0 &&
      state.exitSignal === null &&
      state.escalated === false,
  };
}

export async function qualify(file: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const { spec, definition, instance, url } = await configure(file);
  const start = performance.now();
  const runtime = await startManagedInstance(instance);
  const startupTimeoutMs = definition.health.startupTimeoutSeconds * 1000;
  const startupSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(startupTimeoutMs),
  ]);
  while (
    !(await probeConfiguredHealth(url, definition.health, fetch, startupSignal))
      .ok
  ) {
    startupSignal.throwIfAborted();
    if (!runtime.pid || !isPidAlive(runtime.pid))
      throw new Error("Engine exited during startup");
    await pause(400, undefined, { signal: startupSignal });
  }
  const startupMs = Math.round(performance.now() - start);
  const models = await requestJsonProbe(url + "/v1/models", {
    signal,
    timeoutMs: definition.health.timeoutMs,
    redirect: "error",
  });
  if (!models.ok)
    throw new Error(
      "Upstream /v1/models failed: " + (models.error ?? models.status),
    );
  const ids = modelRecordsFromProbe(models).map((item) => item.id);
  const model =
    spec.engineConfig.servedModelName ??
    (ids.length === 1 ? ids[0] : undefined);
  if (!model || !ids.includes(model))
    throw new Error(
      "Expected one model or an explicit servedModelName in /v1/models",
    );
  const modelId = spec.engineConfig.servedModelName ? name : model;
  createApiProxyQuickRoute({
    targetName: name,
    modelId,
    model: null,
    endpointId: instanceEndpointId(name),
  });
  const applied = await applyConfigFromDisk();
  if (!applied.applied) throw new Error(JSON.stringify(applied.issues));
  const app = new Hono();
  registerOpenAiProxyRoutes(app, "/v1");
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Proxy did not bind");
    const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
    const listing = await requestJsonProbe(baseUrl + "/models", { signal });
    if (
      !listing.ok ||
      !modelRecordsFromProbe(listing).some((item) => item.id === modelId)
    )
      throw new Error("Proxy did not publish the route");
    const initial = await observeMemory();
    const client = createChatClient(
      baseUrl,
      modelId,
      signal,
      spec.reasoningEffort,
    );
    const checks = await qualifyChat(client, signal);
    const memory = await observeMemory();
    if (!runtime.pid || supervisor.getState(name)?.pid !== runtime.pid)
      throw new Error("Managed engine changed during qualification");
    const beforeRestart = await stopAndCheck([
      runtime.pid,
      ...(initial?.processIds ?? []),
      ...(memory?.processIds ?? []),
    ]);
    let afterRestart = null;
    let restartAndChatMs = null;
    if (beforeRestart.cleanedUp) {
      signal.throwIfAborted();
      const restart = performance.now();
      await client.plain(startupTimeoutMs);
      const restarted = supervisor.getState(name);
      if (!restarted?.pid || restarted.pid === runtime.pid)
        throw new Error("Proxy cold restart did not serve a fresh completion");
      restartAndChatMs = Math.round(performance.now() - restart);
      afterRestart = await stopAndCheck([
        restarted.pid,
        ...((await observeMemory())?.processIds ?? []),
      ]);
    }
    const shutdownVerified = [beforeRestart, afterRestart].every(
      (stop) => stop !== null && stop.cleanedUp && stop.graceful,
    );
    return {
      passed:
        shutdownVerified && Object.values(checks).every((check) => check.ok),
      definition: definition.id,
      version: spec.version,
      nativeVersion: spec.nativeVersion ?? null,
      concurrencyLimit: definition.concurrencyLimit ?? null,
      model,
      checkedAt: new Date().toISOString(),
      startupMs,
      restartAndChatMs,
      stops: { beforeRestart, afterRestart },
      shutdownVerified,
      checks,
      memory: memory && {
        anonBytes: memory.anonBytes,
        fileBytes: memory.fileBytes,
        devices: memory.deviceByIndex.length ? memory.deviceByIndex : null,
      },
    };
  } finally {
    server.close();
  }
}

export async function shutdown() {
  await supervisor.shutdownAll();
  nvidiaTelemetry.close();
}
