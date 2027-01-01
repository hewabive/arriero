import type {
  ApiProxyInflightControlAction,
  ApiProxyInflightControlAvailability,
  ApiProxyInflightControlResult,
  ApiProxyInflightControls,
  ApiProxyInflightControlUnavailableReason,
  ApiProxyInflightDetail,
  ApiProxyInflightPhase,
  ApiProxyInflightRequest,
} from "@arriero/core";

import { errorMessage } from "../utils/error-message.js";
import { newId } from "../utils/id.js";

type InflightEntry = {
  id: string;
  originId: string | null;
  targetId: string | null;
  modelId: string;
  sourceId: string | null;
  sourceName: string | null;
  protocol: "openai" | "anthropic";
  stream: boolean;
  phase: ApiProxyInflightPhase;
  enqueuedAt: number;
  dispatchedAt: number | null;
  reasoningStartedAt: number | null;
  firstTokenAt: number | null;
  promptTokens: number | null;
  completionTokens: number;
  prefillTotalTokens: number | null;
  prefillProcessedTokens: number | null;
  prefillCachedTokens: number | null;
  reasoningText: string;
  reasoningCharsTotal: number;
  answerText: string;
  answerCharsTotal: number;
  toolCalls: { id: string | null; name: string | null; arguments: string }[];
  continuation: boolean;
  controlHandlers: Partial<
    Record<ApiProxyInflightControlAction, ApiProxyInflightControlHandler>
  >;
  controlControllers: Partial<
    Record<ApiProxyInflightControlAction, AbortController>
  >;
  endedAt: number | null;
};

const DEFAULT_INFLIGHT_ENDED_RETAIN_MS = 15 * 1000;
const SLOT_RELEASE_COOLDOWN_MS = 2 * 1000;
const REASONING_BUFFER_CAP = 256 * 1024;
const ANSWER_BUFFER_CAP = 64 * 1024;
const TOOL_ARGS_BUFFER_CAP = 16 * 1024;

function appendCapped(buffer: string, addition: string, cap: number): string {
  if (addition.length === 0) {
    return buffer;
  }
  const next = buffer + addition;
  return next.length > cap ? next.slice(next.length - cap) : next;
}

type ApiProxyInflightControlHandler = {
  unavailableReason?: () => ApiProxyInflightControlUnavailableReason | null;
  execute: () =>
    | void
    | ApiProxyInflightControlResult
    | Promise<void | ApiProxyInflightControlResult>;
};

function controlKey(
  action: ApiProxyInflightControlAction,
): keyof ApiProxyInflightControls {
  if (action === "force-answer") {
    return "forceAnswer";
  }
  return action;
}

function controlAvailability(
  entry: InflightEntry,
  action: ApiProxyInflightControlAction,
): ApiProxyInflightControlAvailability {
  if (entry.endedAt !== null) {
    return { available: false, reason: "request-finished" };
  }
  const handler = entry.controlHandlers[action];
  if (!handler) {
    return { available: false, reason: "not-supported" };
  }
  if (action === "force-answer") {
    if (entry.phase === "queued" || entry.phase === "prefilling") {
      return { available: false, reason: "not-ready" };
    }
    if (entry.phase !== "thinking") {
      return { available: false, reason: "too-late" };
    }
  }
  const reason = handler.unavailableReason?.() ?? null;
  return { available: reason === null, reason };
}

function entryControls(entry: InflightEntry): ApiProxyInflightControls {
  const controls = {} as ApiProxyInflightControls;
  for (const action of ["force-answer", "finish", "cancel"] as const) {
    controls[controlKey(action)] = controlAvailability(entry, action);
  }
  return controls;
}

type ApiProxyInflightRegistryOptions = {
  now?: () => number;
  endedRetainMs?: number;
};

export type ApiProxySlotActivity = {
  targetId: string;
  startedAt: number;
  endedAt: number;
};

type ContinuationHold = {
  targetId: string;
  sourceId: string | null;
  toolCallIds: Set<string>;
  expiresAt: number;
};

export type ApiProxyInflightHandle = {
  readonly id: string;
  setModel(modelId: string): void;
  setOrigin(originId: string): void;
  setSource(sourceId: string, sourceName: string): void;
  setTarget(targetId: string | null): void;
  setStream(stream: boolean): void;
  dispatched(): void;
  firstReasoning(): void;
  firstToken(promptTokens?: number | null): void;
  setPromptTokens(value: number | null): void;
  setCompletionTokens(value: number): void;
  setPrefillProgress(progress: {
    total: number;
    processed: number;
    cache: number;
  }): void;
  appendReasoning(text: string): void;
  appendAnswer(text: string): void;
  appendToolCall(delta: {
    index: number;
    id?: string | undefined;
    name?: string | undefined;
    arguments?: string | undefined;
  }): void;
  setControl(
    action: ApiProxyInflightControlAction,
    handler: ApiProxyInflightControlHandler | null,
  ): void;
  controlSignal(action: ApiProxyInflightControlAction): AbortSignal;
  continueToolCalls(toolCallIds: string[]): void;
  isContinuation(): boolean;
  end(ok?: boolean, continuationHoldMs?: number): void;
};

function toView(entry: InflightEntry, at: number): ApiProxyInflightRequest {
  const endAt = entry.endedAt ?? at;
  const waitingMs = Math.max(
    0,
    Math.round((entry.dispatchedAt ?? endAt) - entry.enqueuedAt),
  );
  const prefillEndAt = entry.reasoningStartedAt ?? entry.firstTokenAt ?? endAt;
  const prefillMs =
    entry.dispatchedAt === null
      ? null
      : Math.max(0, Math.round(prefillEndAt - entry.dispatchedAt));
  const thinkingMs =
    entry.reasoningStartedAt === null
      ? null
      : Math.max(
          0,
          Math.round((entry.firstTokenAt ?? endAt) - entry.reasoningStartedAt),
        );
  const generatingMs =
    entry.firstTokenAt === null
      ? null
      : Math.max(0, Math.round(endAt - entry.firstTokenAt));
  return {
    id: entry.id,
    originId: entry.originId,
    modelId: entry.modelId,
    sourceId: entry.sourceId,
    sourceName: entry.sourceName,
    protocol: entry.protocol,
    stream: entry.stream,
    phase: entry.phase,
    waitingMs,
    prefillMs,
    thinkingMs,
    generatingMs,
    promptTokens: entry.promptTokens,
    completionTokens: entry.completionTokens,
    prefillTotalTokens: entry.prefillTotalTokens,
    prefillProcessedTokens: entry.prefillProcessedTokens,
    prefillCachedTokens: entry.prefillCachedTokens,
    reasoningChars: entry.reasoningCharsTotal,
    answerChars: entry.answerCharsTotal,
    toolCalls: entry.toolCalls.filter(Boolean).length,
    controls: entryControls(entry),
  };
}

export class ApiProxyInflightRegistry {
  private readonly entries = new Map<string, InflightEntry>();
  private readonly branches = new Set<{ targetId: string }>();
  private holds: ContinuationHold[] = [];
  private readonly clock: () => number;
  private readonly endedRetainMs: number;

  constructor(options: ApiProxyInflightRegistryOptions = {}) {
    this.clock = options.now ?? (() => performance.now());
    this.endedRetainMs =
      options.endedRetainMs ?? DEFAULT_INFLIGHT_ENDED_RETAIN_MS;
  }

  begin(input: {
    modelId: string;
    protocol: "openai" | "anthropic";
    targetId?: string | null;
    stream?: boolean;
  }): ApiProxyInflightHandle {
    const startedAt = this.clock();
    const entry: InflightEntry = {
      id: newId(),
      originId: null,
      targetId: input.targetId ?? null,
      modelId: input.modelId,
      sourceId: null,
      sourceName: null,
      protocol: input.protocol,
      stream: input.stream ?? false,
      phase: "queued",
      enqueuedAt: startedAt,
      dispatchedAt: null,
      reasoningStartedAt: null,
      firstTokenAt: null,
      promptTokens: null,
      completionTokens: 0,
      prefillTotalTokens: null,
      prefillProcessedTokens: null,
      prefillCachedTokens: null,
      reasoningText: "",
      reasoningCharsTotal: 0,
      answerText: "",
      answerCharsTotal: 0,
      toolCalls: [],
      continuation: false,
      controlHandlers: {},
      controlControllers: {},
      endedAt: null,
    };
    this.entries.set(entry.id, entry);
    return {
      id: entry.id,
      setModel: (modelId) => {
        entry.modelId = modelId;
      },
      setOrigin: (originId) => {
        entry.originId = originId;
      },
      setSource: (sourceId, sourceName) => {
        entry.sourceId = sourceId;
        entry.sourceName = sourceName;
      },
      setTarget: (targetId) => {
        entry.targetId = targetId;
      },
      setStream: (stream) => {
        entry.stream = stream;
      },
      dispatched: () => {
        if (entry.dispatchedAt === null) {
          entry.dispatchedAt = this.clock();
        }
        if (entry.phase === "queued") {
          entry.phase = "prefilling";
        }
      },
      firstReasoning: () => {
        if (entry.reasoningStartedAt === null) {
          entry.reasoningStartedAt = this.clock();
        }
        if (entry.phase === "queued" || entry.phase === "prefilling") {
          entry.phase = "thinking";
        }
      },
      firstToken: (promptTokens) => {
        if (entry.firstTokenAt === null) {
          entry.firstTokenAt = this.clock();
        }
        entry.phase = "generating";
        if (
          promptTokens !== undefined &&
          promptTokens !== null &&
          entry.promptTokens === null
        ) {
          entry.promptTokens = promptTokens;
        }
      },
      setPromptTokens: (value) => {
        if (value !== null && entry.promptTokens === null) {
          entry.promptTokens = value;
        }
      },
      setCompletionTokens: (value) => {
        if (value > entry.completionTokens) {
          entry.completionTokens = value;
        }
      },
      setPrefillProgress: (progress) => {
        entry.prefillTotalTokens = progress.total;
        entry.prefillProcessedTokens = progress.processed;
        entry.prefillCachedTokens = progress.cache;
        if (entry.promptTokens === null && progress.total > 0) {
          entry.promptTokens = progress.total;
        }
      },
      appendReasoning: (text) => {
        if (text.length === 0) {
          return;
        }
        entry.reasoningCharsTotal += text.length;
        entry.reasoningText = appendCapped(
          entry.reasoningText,
          text,
          REASONING_BUFFER_CAP,
        );
      },
      appendAnswer: (text) => {
        if (text.length === 0) {
          return;
        }
        entry.answerCharsTotal += text.length;
        entry.answerText = appendCapped(
          entry.answerText,
          text,
          ANSWER_BUFFER_CAP,
        );
      },
      appendToolCall: (delta) => {
        const existing = entry.toolCalls[delta.index] ?? {
          id: null,
          name: null,
          arguments: "",
        };
        entry.toolCalls[delta.index] = {
          id: delta.id ?? existing.id,
          name: delta.name ?? existing.name,
          arguments: appendCapped(
            existing.arguments,
            delta.arguments ?? "",
            TOOL_ARGS_BUFFER_CAP,
          ),
        };
        if (entry.phase !== "queued" && entry.phase !== "prefilling") {
          entry.phase = "tool";
        }
      },
      setControl: (action, handler) => {
        if (handler) {
          entry.controlHandlers[action] = handler;
        } else {
          delete entry.controlHandlers[action];
        }
      },
      controlSignal: (action) => {
        let controller = entry.controlControllers[action];
        if (!controller || controller.signal.aborted) {
          controller = new AbortController();
          entry.controlControllers[action] = controller;
        }
        entry.controlHandlers[action] = {
          execute: () => {
            controller.abort();
          },
        };
        return controller.signal;
      },
      continueToolCalls: (toolCallIds) => {
        entry.continuation = true;
        this.claimHold(entry.sourceId, toolCallIds);
      },
      isContinuation: () => entry.continuation,
      end: (ok = true, continuationHoldMs = 0) => {
        if (entry.endedAt !== null) {
          return;
        }
        entry.endedAt = this.clock();
        entry.phase = ok ? "done" : "failed";
        if (ok && continuationHoldMs > 0) {
          this.holdForContinuation(entry, entry.endedAt + continuationHoldMs);
        }
      },
    };
  }

  private holdForContinuation(entry: InflightEntry, expiresAt: number): void {
    if (entry.toolCalls.length === 0 || entry.targetId === null) {
      return;
    }
    this.holds.push({
      targetId: entry.targetId,
      sourceId: entry.sourceId,
      toolCallIds: new Set(
        entry.toolCalls
          .map((call) => call.id)
          .filter((id): id is string => id !== null && id.length > 0),
      ),
      expiresAt,
    });
  }

  private sweepHolds(at: number): void {
    this.holds = this.holds.filter((hold) => hold.expiresAt > at);
  }

  private claimHold(sourceId: string | null, toolCallIds: string[]): void {
    this.sweepHolds(this.clock());
    const ownHold = (matches: (hold: ContinuationHold) => boolean) =>
      this.holds.find((hold) => hold.sourceId === sourceId && matches(hold));
    const claimed =
      ownHold((hold) => toolCallIds.some((id) => hold.toolCallIds.has(id))) ??
      ownHold((hold) => hold.toolCallIds.size === 0);
    if (claimed) {
      this.holds = this.holds.filter((hold) => hold !== claimed);
    }
  }

  continuationHoldTargetIds(): string[] {
    this.sweepHolds(this.clock());
    return this.holds.map((hold) => hold.targetId);
  }

  private sweepEnded(at: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.endedAt !== null && at - entry.endedAt > this.endedRetainMs) {
        this.entries.delete(id);
      }
    }
  }

  activeCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.endedAt === null) {
        count += 1;
      }
    }
    return count;
  }

  beginBranch(targetId: string): () => void {
    const branch = { targetId };
    this.branches.add(branch);
    return () => {
      this.branches.delete(branch);
    };
  }

  activeTargetIds(): Set<string> {
    const targetIds = new Set(
      [...this.branches].map((branch) => branch.targetId),
    );
    for (const entry of this.entries.values()) {
      if (entry.endedAt === null && entry.targetId !== null) {
        targetIds.add(entry.targetId);
      }
    }
    return targetIds;
  }

  recentSlotActivity(): ApiProxySlotActivity[] {
    const at = this.clock();
    const since = at - SLOT_RELEASE_COOLDOWN_MS;
    const activity: ApiProxySlotActivity[] = [];
    for (const entry of this.entries.values()) {
      if (entry.targetId === null || entry.dispatchedAt === null) {
        continue;
      }
      const startedAt = Math.max(since, entry.dispatchedAt);
      const endedAt = entry.endedAt ?? at;
      if (endedAt > startedAt) {
        activity.push({ targetId: entry.targetId, startedAt, endedAt });
      }
    }
    return activity;
  }

  snapshotByTarget(
    excludeIds?: Set<string>,
  ): Map<string, ApiProxyInflightRequest[]> {
    const at = this.clock();
    this.sweepEnded(at);
    const byTarget = new Map<string, ApiProxyInflightRequest[]>();
    for (const entry of this.entries.values()) {
      if (entry.targetId === null || excludeIds?.has(entry.id)) {
        continue;
      }
      const view = toView(entry, at);
      const list = byTarget.get(entry.targetId);
      if (list) {
        list.push(view);
      } else {
        byTarget.set(entry.targetId, [view]);
      }
    }
    return byTarget;
  }

  snapshotList(): ApiProxyInflightRequest[] {
    const at = this.clock();
    this.sweepEnded(at);
    return [...this.entries.values()].map((entry) => toView(entry, at));
  }

  snapshotByModel(): Map<string, ApiProxyInflightRequest[]> {
    const at = this.clock();
    this.sweepEnded(at);
    const byModel = new Map<string, ApiProxyInflightRequest[]>();
    for (const entry of this.entries.values()) {
      if (entry.modelId === "") {
        continue;
      }
      const view = toView(entry, at);
      const list = byModel.get(entry.modelId);
      if (list) {
        list.push(view);
      } else {
        byModel.set(entry.modelId, [view]);
      }
    }
    return byModel;
  }

  getDetail(id: string): ApiProxyInflightDetail | null {
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    return {
      id: entry.id,
      modelId: entry.modelId,
      protocol: entry.protocol,
      phase: entry.phase,
      reasoningText: entry.reasoningText,
      reasoningChars: entry.reasoningCharsTotal,
      reasoningTruncated:
        entry.reasoningCharsTotal > entry.reasoningText.length,
      answerText: entry.answerText,
      answerChars: entry.answerCharsTotal,
      answerTruncated: entry.answerCharsTotal > entry.answerText.length,
      toolCalls: entry.toolCalls
        .filter(Boolean)
        .map((call) => ({ name: call.name, arguments: call.arguments })),
      completionTokens: entry.completionTokens,
      controls: entryControls(entry),
    };
  }

  async requestControl(
    id: string,
    action: ApiProxyInflightControlAction,
  ): Promise<ApiProxyInflightControlResult> {
    const entry = this.entries.get(id);
    if (!entry || entry.endedAt !== null) {
      return { status: "not-found", message: null };
    }
    const availability = controlAvailability(entry, action);
    if (!availability.available) {
      return {
        status:
          availability.reason === "request-finished"
            ? "not-found"
            : (availability.reason ?? "not-supported"),
        message: null,
      };
    }
    const handler = entry.controlHandlers[action];
    if (!handler) {
      return { status: "not-supported", message: null };
    }
    try {
      const result = await handler.execute();
      return result ?? { status: "ok", message: null };
    } catch (error) {
      return { status: "failed", message: errorMessage(error) };
    }
  }

  reset(): void {
    this.entries.clear();
    this.branches.clear();
    this.holds = [];
  }
}

export const apiProxyInflight = new ApiProxyInflightRegistry();
