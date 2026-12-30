import {
  argString,
  defaultApiEndpointStreamTerminal,
  engineDescriptor,
  impliedInstanceModelId,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  type ApiEndpointRecord,
  type ApiEndpointStreamTerminal,
  type ApiProxyTargetRecord,
  type EngineTranslationDialectId,
  type Instance,
} from "@arriero/core";

import { parseLaunchSnapshot } from "../process/launch-snapshot.js";
import { activeLaunchSnapshot } from "../process/runtime-endpoint.js";
import { openProcessRunForInstance } from "../process/runs-repository.js";
import { listInstances } from "../instances/repository.js";
import { apiEndpointAuthHeaders, getApiEndpointById } from "./endpoints.js";
import {
  proxyEngineGates,
  type ProxyEngineGates,
} from "./engine-capabilities.js";
import { CLIENT_METRICS_LABEL_HEADER } from "./http.js";
import {
  apiProxyOperationSpec,
  type ApiProxyProtocolDiagnostic,
  type ApiProxyProtocolOperation,
} from "./protocol.js";
import { getApiProxySettings } from "./settings.js";
import { resolveApiProxyTarget } from "./targets.js";
import { shouldTranslateAnthropicMessages } from "./translation.js";

function runtimeModelId(instance: Instance) {
  const configured =
    instance.kind === "openai-server"
      ? activeLaunchSnapshot(instance.name)?.configured
      : null;
  return configured ? configured.model : impliedInstanceModelId(instance);
}

export type ApiProxyUpstreamContext = {
  baseUrl: string;
  modelOverride: string | null;
  instanceId: string | null;
  endpointId: string | null;
  engine: ProxyEngineGates;
  authHeaders: Record<string, string>;
  translateAnthropic: boolean;
  omittedCacheReadIsZero: boolean;
  translationDialect: EngineTranslationDialectId;
  stripClientHeaders: string[];
  streamTerminal: ApiEndpointStreamTerminal;
  streamIdleTimeoutMs: number | null;
};

function apiEndpointStreamTerminal(
  endpoint: ApiEndpointRecord | null,
): ApiEndpointStreamTerminal {
  return (
    endpoint?.streamTerminal ??
    defaultApiEndpointStreamTerminal(endpoint?.kind ?? "managed-instance")
  );
}

function upstreamTranslationDialect(
  endpoint: ApiEndpointRecord | null,
  instance: Instance | null,
): EngineTranslationDialectId {
  if (instance) {
    return engineDescriptor(instance.kind).proxy.translationDialect;
  }
  if (!endpoint || endpoint.nodeId || endpoint.profile === "llama-native") {
    return "llama-server";
  }
  return "openai-compatible";
}

function apiEndpointStreamIdleTimeoutMs(
  endpoint: ApiEndpointRecord | null,
): number | null {
  const configured =
    endpoint?.streamIdleTimeoutMs ??
    getApiProxySettings().streamIdleTimeoutMs ??
    DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  return configured === 0 ? null : configured;
}

const METRICS_LABEL_HEADER_ARG = "--tokenizer-metrics-custom-labels-header";

export function instanceMetricsLabelHeader(
  instance: Instance | null,
): string | null {
  if (!instance) {
    return null;
  }
  const name =
    argString(instance.args, [METRICS_LABEL_HEADER_ARG])?.toLowerCase() ?? null;
  return name && name !== CLIENT_METRICS_LABEL_HEADER ? name : null;
}

const cacheReportByInstance = new Map<
  string,
  { runId: string; enabled: boolean }
>();

function instanceOmitsZeroCacheRead(instance: Instance | null): boolean {
  if (!instance) {
    return false;
  }
  const cacheReportArg = engineDescriptor(instance.kind).proxy.cacheReportArg;
  if (!cacheReportArg) {
    return false;
  }
  const run = openProcessRunForInstance(instance.name);
  if (!run) {
    return false;
  }
  const cached = cacheReportByInstance.get(instance.name);
  if (cached?.runId === run.id) {
    return cached.enabled;
  }
  const enabled =
    parseLaunchSnapshot(run.launchSnapshot)?.cliArgs.includes(
      cacheReportArg,
    ) === true;
  cacheReportByInstance.set(instance.name, { runId: run.id, enabled });
  return enabled;
}

export type ApiProxyUpstreamContextResolution =
  | { ok: true; context: ApiProxyUpstreamContext }
  | { ok: false; diagnostic: ApiProxyProtocolDiagnostic };

export function resolveApiProxyUpstreamContext(input: {
  target: ApiProxyTargetRecord;
  operation: ApiProxyProtocolOperation;
}): ApiProxyUpstreamContextResolution {
  const instances = listInstances();
  const endpoint = getApiEndpointById(input.target.endpointId, instances);
  const targetResolution = resolveApiProxyTarget(
    input.target,
    instances,
    endpoint ? [endpoint] : [],
  );
  if (!targetResolution.enabled) {
    return {
      ok: false,
      diagnostic: {
        status: 503,
        code: "arriero_proxy_upstream_unavailable",
        param: "model",
        message:
          targetResolution.error ??
          `Proxy target ${input.target.name} endpoint is unavailable.`,
      },
    };
  }
  const auth = apiEndpointAuthHeaders(targetResolution.endpointId);
  if (!auth.ok) {
    return {
      ok: false,
      diagnostic: {
        status: 503,
        code: "arriero_proxy_upstream_unavailable",
        param: "model",
        message: auth.error,
      },
    };
  }
  const translateAnthropic = shouldTranslateAnthropicMessages(
    input.operation,
    targetResolution.profile,
  );
  const renamedMetricsLabelHeader = instanceMetricsLabelHeader(
    targetResolution.instance,
  );
  return {
    ok: true,
    context: {
      baseUrl: targetResolution.baseUrl,
      modelOverride:
        input.target.model ??
        (targetResolution.instance
          ? runtimeModelId(targetResolution.instance)
          : null),
      instanceId: targetResolution.instanceId,
      endpointId: targetResolution.endpointId,
      engine: proxyEngineGates(targetResolution.instance),
      authHeaders: auth.headers,
      translateAnthropic,
      omittedCacheReadIsZero:
        apiProxyOperationSpec(input.operation)?.promptCacheUsage === true &&
        instanceOmitsZeroCacheRead(targetResolution.instance),
      translationDialect: upstreamTranslationDialect(
        endpoint,
        targetResolution.instance,
      ),
      stripClientHeaders: renamedMetricsLabelHeader
        ? [renamedMetricsLabelHeader]
        : [],
      streamTerminal: apiEndpointStreamTerminal(endpoint),
      streamIdleTimeoutMs: apiEndpointStreamIdleTimeoutMs(endpoint),
    },
  };
}
