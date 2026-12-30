import {
  engineDescriptor,
  type EngineLogParserId,
  type InstanceKind,
} from "@arriero/core";

import { emptyMemoryLayout, pendingLoadProgress } from "./types.js";
import { llamaLogParser } from "./llama.js";
import { vllmLogParser } from "./vllm.js";
import { sglangLogParser } from "./sglang.js";
import type { EngineLogParser } from "./types.js";

const ENGINE_LOG_PARSERS: Record<EngineLogParserId, EngineLogParser> = {
  generic: {
    parse: () => ({
      listeningUrl: null,
      modelPath: null,
      modelAlias: null,
      contextSize: null,
      gpuLayers: null,
      slots: null,
      ready: false,
      warnings: [],
      errors: [],
      notices: [],
      loadProgress: pendingLoadProgress(),
      memoryLayout: emptyMemoryLayout(),
    }),
  },
  llama: llamaLogParser,
  vllm: vllmLogParser,
  sglang: sglangLogParser,
};

export function engineLogParser(kind: InstanceKind): EngineLogParser {
  return ENGINE_LOG_PARSERS[engineDescriptor(kind).logs.parser];
}

export * from "./types.js";
