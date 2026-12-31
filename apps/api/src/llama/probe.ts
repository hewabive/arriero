import type {
  ApiProbeRequest,
  ApiProbeResult,
  Instance,
  EndpointProbe,
  InstanceProbe,
  LlamaModelDiagnostics,
} from "@arriero/core";

import { connect } from "node:net";
import { performance } from "node:perf_hooks";

import { instanceApiProbeTarget } from "./api-probe-request.js";
import {
  modelRecordsFromProbe,
  objectBody,
  probeJson,
  requestJsonProbe,
} from "../instances/endpoint.js";
import {
  runtimeInstanceBaseUrl,
  runtimeRpcWorkerEndpoint,
} from "../process/runtime-endpoint.js";

export * from "./errors.js";
export * from "./capabilities.js";
export * from "./model-actions.js";
export * from "./api-probe-request.js";

const API_PROBE_TIMEOUT_MS = 10 * 60 * 1_000;
const ROUTER_MODEL_DIAGNOSTICS_LIMIT = 12;

const LLAMA_PROBE_PATHS = {
  health: "/health",
  props: "/props",
  slots: "/slots",
  models: "/v1/models",
} as const;

function failedEndpoint(url: string, error: string): EndpointProbe {
  return {
    ok: false,
    url,
    status: null,
    latencyMs: 0,
    error,
  };
}

export function offlineLlamaProbe(
  instance: Instance,
  error: string,
): InstanceProbe {
  const baseUrl = runtimeInstanceBaseUrl(instance);
  const endpoint = (path: string): EndpointProbe =>
    failedEndpoint(baseUrl ? `${baseUrl}${path}` : "", error);
  return {
    baseUrl,
    health: endpoint(LLAMA_PROBE_PATHS.health),
    models: endpoint(LLAMA_PROBE_PATHS.models),
    llama: {
      props: endpoint(LLAMA_PROBE_PATHS.props),
      slots: endpoint(LLAMA_PROBE_PATHS.slots),
      modelDiagnostics: {},
    },
  };
}

function isRouterProps(probe: EndpointProbe): boolean {
  return objectBody(probe)?.role === "router";
}

function shouldProbeRouterModelDiagnostics(status: string | null) {
  return ["loaded", "sleeping"].includes(status?.toLowerCase() ?? "");
}

function routerModelQuery(model: string) {
  return new URLSearchParams({ model, autoload: "false" }).toString();
}

export function probeLlamaSlots(baseUrl: string, model: string | null) {
  const query = model ? "?" + routerModelQuery(model) : "";
  return requestJsonProbe(baseUrl + LLAMA_PROBE_PATHS.slots + query, {
    redirect: "error",
  });
}

async function probeRouterModelDiagnostics(
  baseUrl: string,
  models: EndpointProbe,
): Promise<Record<string, LlamaModelDiagnostics>> {
  const activeModels = modelRecordsFromProbe(models)
    .filter((model) => shouldProbeRouterModelDiagnostics(model.status))
    .slice(0, ROUTER_MODEL_DIAGNOSTICS_LIMIT);

  const entries = await Promise.all(
    activeModels.map(async (model) => {
      const query = routerModelQuery(model.id);
      const [props, slots, metrics, loraAdapters] = await Promise.all([
        probeJson(`${baseUrl}/props?${query}`),
        probeJson(`${baseUrl}/slots?${query}`),
        probeJson(`${baseUrl}/metrics?${query}`),
        probeJson(`${baseUrl}/lora-adapters?${query}`),
      ]);

      return [
        model.id,
        {
          id: model.id,
          props,
          slots,
          metrics,
          loraAdapters,
        },
      ] as const;
    }),
  );

  return Object.fromEntries(entries);
}

export async function requestInstanceApiProbe(
  instance: Instance,
  input: ApiProbeRequest,
): Promise<ApiProbeResult> {
  const target = instanceApiProbeTarget(instance, input);

  return {
    kind: input.kind,
    endpoint: target.endpoint,
    requestBody: target.requestBody,
    response: await requestJsonProbe(target.url, {
      method: "POST",
      body: JSON.stringify(target.requestBody),
      headers: { "content-type": "application/json" },
      timeoutMs: API_PROBE_TIMEOUT_MS,
    }),
  };
}

const RPC_PROBE_TIMEOUT_MS = 1_500;

function probeTcpAccept(
  host: string,
  port: number,
  url: string,
): Promise<EndpointProbe> {
  return new Promise((resolveDone) => {
    const started = performance.now();
    const socket = connect({ host, port });
    let settled = false;
    const finish = (probe: EndpointProbe) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolveDone(probe);
    };
    socket.setTimeout(RPC_PROBE_TIMEOUT_MS);
    socket.once("connect", () =>
      finish({
        ok: true,
        url,
        status: null,
        latencyMs: performance.now() - started,
      }),
    );
    socket.once("timeout", () =>
      finish({
        ok: false,
        url,
        status: null,
        latencyMs: performance.now() - started,
        error: "connection timed out",
      }),
    );
    socket.once("error", (error) =>
      finish({
        ok: false,
        url,
        status: null,
        latencyMs: performance.now() - started,
        error: (error as Error).message,
      }),
    );
  });
}

export function offlineRpcWorkerProbe(
  instance: Instance,
  error: string,
): InstanceProbe {
  const endpoint = runtimeRpcWorkerEndpoint(instance);
  const url = endpoint ? `tcp://${endpoint.host}:${endpoint.port}` : "";
  return {
    baseUrl: url,
    health: failedEndpoint(url, error),
    models: null,
    llama: null,
  };
}

export async function probeRpcWorker(
  instance: Instance,
): Promise<InstanceProbe> {
  const endpoint = runtimeRpcWorkerEndpoint(instance);
  if (!endpoint) {
    return offlineRpcWorkerProbe(
      instance,
      "rpc-server endpoint is not configured (--host/--port)",
    );
  }
  const url = `tcp://${endpoint.host}:${endpoint.port}`;
  return {
    baseUrl: url,
    health: await probeTcpAccept(endpoint.host, endpoint.port, url),
    models: null,
    llama: null,
  };
}

export async function probeLlamaServer(
  instance: Instance,
): Promise<InstanceProbe> {
  const baseUrl = runtimeInstanceBaseUrl(instance);
  if (!baseUrl) {
    return offlineLlamaProbe(
      instance,
      "UNIX socket probing is not implemented yet",
    );
  }

  const [health, props, slots, models] = await Promise.all([
    probeJson(`${baseUrl}${LLAMA_PROBE_PATHS.health}`),
    probeJson(`${baseUrl}${LLAMA_PROBE_PATHS.props}`),
    probeJson(`${baseUrl}${LLAMA_PROBE_PATHS.slots}`),
    probeJson(`${baseUrl}${LLAMA_PROBE_PATHS.models}`),
  ]);
  const modelDiagnostics =
    isRouterProps(props) && models.ok
      ? await probeRouterModelDiagnostics(baseUrl, models)
      : {};

  return {
    baseUrl,
    health,
    models,
    llama: { props, slots, modelDiagnostics },
  };
}
