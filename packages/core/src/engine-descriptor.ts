import type { Instance } from "./instance.js";

export const INSTANCE_KINDS = [
  "llama-server",
  "rpc-worker",
  "openai-server",
  "vllm",
  "sglang",
  "ktransformers",
] as const;

export type InstanceKind = (typeof INSTANCE_KINDS)[number];

export type EngineProbeId =
  | "llama-http"
  | "tcp-accept"
  | "openai-http"
  | "configured-http";
export type EngineNativeApiId = "llama" | "none";
export type EngineArgvBuilderId = "flag-map" | "argparse-flags";
export type EngineLogParserId = "generic" | "llama" | "vllm" | "sglang";
export type EngineArgumentCatalogParserId =
  | "llama-help"
  | "vllm-help"
  | "sglang-help"
  | "none";
export type EngineEstimatorId = "gguf" | "vllm-gpu-util" | "none";
export type EngineBenchmarkServerMetricsId = "vllm-prometheus" | "none";
export type EngineBenchmarkCacheFlushId =
  | "llama-server"
  | "vllm-reset-prefix-cache"
  | "sglang-flush-cache"
  | "restart";
export type EngineResourceProfileId =
  | "declared"
  | "llama-args"
  | "rpc-device-args"
  | "vllm-args"
  | "sglang-args"
  | "ktransformers-hybrid";
export type EnginePreflightId =
  | "openai-server"
  | "llama-server"
  | "vllm"
  | "sglang"
  | "ktransformers"
  | "none";
export type EngineAssessmentFingerprintId =
  | "llama-binary-gguf"
  | "generic"
  | "python-env"
  | "none";
export type EngineProcessTree =
  | { policy: "root-only" }
  | { policy: "all-descendants" }
  | {
      policy: "named-descendants";
      descendantNames: readonly string[];
      routerChildPortsFromLogs: boolean;
    };
export type EngineConcurrencyId =
  | "none"
  | "llama-parallel"
  | "vllm-sequences"
  | "sglang-max-running-requests";
export type EngineTokenCountId = "llama" | "vllm" | "sglang" | "none";
export type EngineTranslationDialectId = "llama-server" | "openai-compatible";
export type EngineEvictionPolicy = "never" | "idle-only" | "preemptible";
export type EngineAdmissionPolicy = "confirmable" | "strict";

export type EngineHttpDescriptor = {
  defaultHost: string;
  defaultPort: number;
  loopbackOnly: boolean;
  hostArgKeys: readonly string[];
  portArgKeys: readonly string[];
  apiPrefixArgKeys: readonly string[];
};

export type EngineProxyCapabilities = {
  serveEndpoint: boolean;
  requestLease: boolean;
  modelLoadUnload: boolean;
  slotSave: boolean;
  streamResume: boolean;
  sseTimings: boolean;
  estimateStreamRate: boolean;
  reasoningControl: boolean;
  translationDialect: EngineTranslationDialectId;
  tokenCount: EngineTokenCountId;
  cacheReportArg: "--enable-cache-report" | null;
};

export type EngineDescriptor = {
  id: InstanceKind;
  displayName: string;
  http: EngineHttpDescriptor;
  proxy: EngineProxyCapabilities;
  probe: { id: EngineProbeId; httpHealth: boolean; httpTimeoutMs?: number };
  nativeApi: EngineNativeApiId;
  launch: {
    injectSlotSavePath: boolean;
    argv: EngineArgvBuilderId;
    argvPrefix: readonly string[];
    pythonModule?: string;
  };
  preflight: {
    engineChecks: EnginePreflightId;
    argumentCatalogParser: EngineArgumentCatalogParserId;
  };
  logs: { parser: EngineLogParserId };
  estimator: EngineEstimatorId;
  benchmarkServerMetrics: EngineBenchmarkServerMetricsId;
  benchmarkCacheFlush: EngineBenchmarkCacheFlushId;
  assessment: {
    fingerprint: EngineAssessmentFingerprintId;
    measuredBaseline: boolean;
  };
  resourceProfile: EngineResourceProfileId;
  processTree: EngineProcessTree;
  concurrency: EngineConcurrencyId;
  admission: EngineAdmissionPolicy;
  defaultEvictionPolicy: EngineEvictionPolicy;
  form: {
    creatable: boolean;
    modelSource: "gguf" | "none" | "free-text" | "definition";
  };
};

const ENGINE_DESCRIPTORS: Record<InstanceKind, EngineDescriptor> = {
  "llama-server": {
    id: "llama-server",
    displayName: "llama-server",
    http: {
      defaultHost: "127.0.0.1",
      defaultPort: 8080,
      loopbackOnly: false,
      hostArgKeys: ["--host"],
      portArgKeys: ["--port"],
      apiPrefixArgKeys: ["--api-prefix"],
    },
    proxy: {
      serveEndpoint: true,
      requestLease: true,
      modelLoadUnload: true,
      slotSave: true,
      streamResume: true,
      sseTimings: true,
      estimateStreamRate: false,
      reasoningControl: true,
      translationDialect: "llama-server",
      tokenCount: "llama",
      cacheReportArg: null,
    },
    probe: { id: "llama-http", httpHealth: true },
    nativeApi: "llama",
    launch: { injectSlotSavePath: true, argv: "flag-map", argvPrefix: [] },
    preflight: {
      engineChecks: "llama-server",
      argumentCatalogParser: "llama-help",
    },
    logs: { parser: "llama" },
    estimator: "gguf",
    benchmarkServerMetrics: "none",
    benchmarkCacheFlush: "llama-server",
    assessment: { fingerprint: "llama-binary-gguf", measuredBaseline: true },
    resourceProfile: "llama-args",
    processTree: {
      policy: "named-descendants",
      descendantNames: ["llama-server"],
      routerChildPortsFromLogs: true,
    },
    concurrency: "llama-parallel",
    admission: "confirmable",
    defaultEvictionPolicy: "preemptible",
    form: { creatable: true, modelSource: "gguf" },
  },
  "rpc-worker": {
    id: "rpc-worker",
    displayName: "rpc-server",
    http: {
      defaultHost: "127.0.0.1",
      defaultPort: 50052,
      loopbackOnly: false,
      hostArgKeys: ["--host"],
      portArgKeys: ["--port", "-p"],
      apiPrefixArgKeys: [],
    },
    proxy: {
      serveEndpoint: false,
      requestLease: false,
      modelLoadUnload: false,
      slotSave: false,
      streamResume: false,
      sseTimings: false,
      estimateStreamRate: false,
      reasoningControl: false,
      translationDialect: "llama-server",
      tokenCount: "none",
      cacheReportArg: null,
    },
    probe: { id: "tcp-accept", httpHealth: false },
    nativeApi: "none",
    launch: { injectSlotSavePath: false, argv: "flag-map", argvPrefix: [] },
    preflight: {
      engineChecks: "none",
      argumentCatalogParser: "none",
    },
    logs: { parser: "llama" },
    estimator: "none",
    benchmarkServerMetrics: "none",
    benchmarkCacheFlush: "restart",
    assessment: { fingerprint: "none", measuredBaseline: false },
    resourceProfile: "rpc-device-args",
    processTree: { policy: "root-only" },
    concurrency: "none",
    admission: "confirmable",
    defaultEvictionPolicy: "never",
    form: { creatable: true, modelSource: "none" },
  },
  "openai-server": {
    id: "openai-server",
    displayName: "OpenAI-compatible server",
    http: {
      defaultHost: "127.0.0.1",
      defaultPort: 8000,
      loopbackOnly: true,
      hostArgKeys: ["--host"],
      portArgKeys: ["--port"],
      apiPrefixArgKeys: [],
    },
    proxy: {
      serveEndpoint: true,
      requestLease: true,
      modelLoadUnload: false,
      slotSave: false,
      streamResume: false,
      sseTimings: false,
      estimateStreamRate: true,
      reasoningControl: false,
      translationDialect: "openai-compatible",
      tokenCount: "none",
      cacheReportArg: null,
    },
    probe: { id: "configured-http", httpHealth: true },
    nativeApi: "none",
    launch: {
      injectSlotSavePath: false,
      argv: "argparse-flags",
      argvPrefix: [],
    },
    preflight: { engineChecks: "openai-server", argumentCatalogParser: "none" },
    logs: { parser: "generic" },
    estimator: "none",
    benchmarkServerMetrics: "none",
    benchmarkCacheFlush: "restart",
    assessment: { fingerprint: "generic", measuredBaseline: true },
    resourceProfile: "declared",
    processTree: { policy: "all-descendants" },
    concurrency: "none",
    admission: "confirmable",
    defaultEvictionPolicy: "idle-only",
    form: { creatable: true, modelSource: "definition" },
  },
  vllm: {
    id: "vllm",
    displayName: "vLLM",
    http: {
      defaultHost: "127.0.0.1",
      defaultPort: 8000,
      loopbackOnly: false,
      hostArgKeys: ["--host"],
      portArgKeys: ["--port"],
      apiPrefixArgKeys: [],
    },
    proxy: {
      serveEndpoint: true,
      requestLease: true,
      modelLoadUnload: false,
      slotSave: false,
      streamResume: false,
      sseTimings: false,
      estimateStreamRate: true,
      reasoningControl: false,
      translationDialect: "openai-compatible",
      tokenCount: "vllm",
      cacheReportArg: null,
    },
    probe: { id: "openai-http", httpHealth: true },
    nativeApi: "none",
    launch: {
      injectSlotSavePath: false,
      argv: "flag-map",
      argvPrefix: ["serve"],
    },
    preflight: {
      engineChecks: "vllm",
      argumentCatalogParser: "vllm-help",
    },
    logs: { parser: "vllm" },
    estimator: "vllm-gpu-util",
    benchmarkServerMetrics: "vllm-prometheus",
    benchmarkCacheFlush: "vllm-reset-prefix-cache",
    assessment: { fingerprint: "python-env", measuredBaseline: true },
    resourceProfile: "vllm-args",
    processTree: { policy: "all-descendants" },
    concurrency: "vllm-sequences",
    admission: "confirmable",
    defaultEvictionPolicy: "preemptible",
    form: { creatable: true, modelSource: "free-text" },
  },
  sglang: {
    id: "sglang",
    displayName: "SGLang",
    http: {
      defaultHost: "127.0.0.1",
      defaultPort: 30000,
      loopbackOnly: true,
      hostArgKeys: ["--host"],
      portArgKeys: ["--port"],
      apiPrefixArgKeys: [],
    },
    proxy: {
      serveEndpoint: true,
      requestLease: true,
      modelLoadUnload: false,
      slotSave: false,
      streamResume: false,
      sseTimings: false,
      estimateStreamRate: true,
      reasoningControl: false,
      translationDialect: "openai-compatible",
      tokenCount: "sglang",
      cacheReportArg: "--enable-cache-report",
    },
    probe: { id: "openai-http", httpHealth: true, httpTimeoutMs: 15_000 },
    nativeApi: "none",
    launch: {
      injectSlotSavePath: false,
      argv: "argparse-flags",
      argvPrefix: [],
      pythonModule: "sglang.launch_server",
    },
    preflight: {
      engineChecks: "sglang",
      argumentCatalogParser: "sglang-help",
    },
    logs: { parser: "sglang" },
    estimator: "none",
    benchmarkServerMetrics: "none",
    benchmarkCacheFlush: "sglang-flush-cache",
    assessment: { fingerprint: "python-env", measuredBaseline: true },
    resourceProfile: "sglang-args",
    processTree: { policy: "all-descendants" },
    concurrency: "sglang-max-running-requests",
    admission: "confirmable",
    defaultEvictionPolicy: "preemptible",
    form: { creatable: true, modelSource: "free-text" },
  },
  ktransformers: {
    id: "ktransformers",
    displayName: "KTransformers (SGLang-KT)",
    http: {
      defaultHost: "127.0.0.1",
      defaultPort: 30000,
      loopbackOnly: true,
      hostArgKeys: ["--host"],
      portArgKeys: ["--port"],
      apiPrefixArgKeys: [],
    },
    proxy: {
      serveEndpoint: true,
      requestLease: true,
      modelLoadUnload: false,
      slotSave: false,
      streamResume: false,
      sseTimings: false,
      estimateStreamRate: false,
      reasoningControl: false,
      translationDialect: "openai-compatible",
      tokenCount: "none",
      cacheReportArg: null,
    },
    probe: { id: "openai-http", httpHealth: true, httpTimeoutMs: 15_000 },
    nativeApi: "none",
    launch: {
      injectSlotSavePath: false,
      argv: "argparse-flags",
      argvPrefix: [],
      pythonModule: "sglang.launch_server",
    },
    preflight: {
      engineChecks: "ktransformers",
      argumentCatalogParser: "sglang-help",
    },
    logs: { parser: "sglang" },
    estimator: "none",
    benchmarkServerMetrics: "none",
    benchmarkCacheFlush: "restart",
    assessment: { fingerprint: "python-env", measuredBaseline: true },
    resourceProfile: "ktransformers-hybrid",
    processTree: { policy: "all-descendants" },
    concurrency: "sglang-max-running-requests",
    admission: "strict",
    defaultEvictionPolicy: "idle-only",
    form: { creatable: true, modelSource: "free-text" },
  },
};

export function engineDescriptor(kind: InstanceKind): EngineDescriptor {
  return ENGINE_DESCRIPTORS[kind];
}

export function instanceEvictionPolicy(
  instance: Pick<Instance, "kind" | "scheduling">,
): EngineEvictionPolicy {
  return (
    instance.scheduling?.evictionPolicy ??
    engineDescriptor(instance.kind).defaultEvictionPolicy
  );
}
