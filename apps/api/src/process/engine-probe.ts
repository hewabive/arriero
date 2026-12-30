import {
  engineDescriptor,
  type EngineProbeId,
  type EngineDefinition,
  type Instance,
  type InstanceKind,
  type InstanceProbe,
} from "@arriero/core";

import {
  offlineLlamaProbe,
  offlineRpcWorkerProbe,
  probeLlamaServer,
  probeRpcWorker,
} from "../llama/probe.js";
import { probeJson, requestJsonProbe } from "../instances/endpoint.js";
import { definitionFor } from "../instances/engine-definitions.js";
import {
  activeLaunchSnapshot,
  runtimeInstanceBaseUrl,
} from "./runtime-endpoint.js";

export type EngineProbeRunner = {
  probe: (instance: Instance) => Promise<InstanceProbe>;
  offline: (instance: Instance, error: string) => InstanceProbe;
};

function offlineOpenAiProbe(instance: Instance, error: string): InstanceProbe {
  const baseUrl = runtimeInstanceBaseUrl(instance);
  const failed = (path: string) => ({
    ok: false,
    url: baseUrl ? `${baseUrl}${path}` : "",
    status: null,
    latencyMs: 0,
    error,
  });
  return {
    baseUrl,
    health: failed("/health"),
    models: failed("/v1/models"),
    llama: null,
  };
}

async function probeOpenAiHttp(instance: Instance): Promise<InstanceProbe> {
  const baseUrl = runtimeInstanceBaseUrl(instance);
  if (!baseUrl) {
    return offlineOpenAiProbe(instance, "HTTP endpoint is not configured.");
  }
  const timeoutMs = engineDescriptor(instance.kind).probe.httpTimeoutMs;
  const probe =
    timeoutMs !== undefined
      ? (url: string) => requestJsonProbe(url, { timeoutMs })
      : probeJson;
  const [health, models] = await Promise.all([
    probe(`${baseUrl}/health`),
    probe(`${baseUrl}/v1/models`),
  ]);
  return {
    baseUrl,
    health,
    models,
    llama: null,
  };
}

export function configuredHealth(instance: Instance) {
  return (
    activeLaunchSnapshot(instance.name)?.configured?.health ??
    definitionFor(instance.engineConfig)?.health
  );
}

function offlineConfigured(instance: Instance, error: string) {
  const probe = offlineOpenAiProbe(instance, error);
  const policy = configuredHealth(instance);
  if (policy && probe.baseUrl) probe.health.url = probe.baseUrl + policy.path;
  return probe;
}

async function probeConfigured(instance: Instance): Promise<InstanceProbe> {
  const policy = configuredHealth(instance);
  const baseUrl = runtimeInstanceBaseUrl(instance);
  if (!policy || !baseUrl)
    return offlineConfigured(
      instance,
      "Engine definition or endpoint is unavailable.",
    );
  const [health, models] = await Promise.all([
    probeConfiguredHealth(baseUrl, policy),
    requestJsonProbe(baseUrl + "/v1/models", {
      timeoutMs: policy.timeoutMs,
      redirect: "error",
    }),
  ]);
  return { baseUrl, health, models, llama: null };
}

export async function probeConfiguredHealth(
  baseUrl: string,
  policy: EngineDefinition["health"],
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const health = await requestJsonProbe(
    baseUrl + policy.path,
    { timeoutMs: policy.timeoutMs, redirect: "error", signal: signal ?? null },
    fetchImpl,
  );
  if (health.ok && policy.readyField) {
    let value: unknown = health.body;
    for (const key of policy.readyField.split(".")) {
      value =
        value && typeof value === "object" && Object.hasOwn(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined;
    }
    if (value !== (policy.readyValue ?? true)) {
      health.ok = false;
      health.error = "Readiness condition not met: " + policy.readyField;
    }
  }
  return health;
}

const ENGINE_PROBES: Record<EngineProbeId, EngineProbeRunner> = {
  "configured-http": { probe: probeConfigured, offline: offlineConfigured },
  "llama-http": { probe: probeLlamaServer, offline: offlineLlamaProbe },
  "tcp-accept": { probe: probeRpcWorker, offline: offlineRpcWorkerProbe },
  "openai-http": { probe: probeOpenAiHttp, offline: offlineOpenAiProbe },
};

export function engineProbe(kind: InstanceKind): EngineProbeRunner {
  return ENGINE_PROBES[engineDescriptor(kind).probe.id];
}
