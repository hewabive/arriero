import { setTimeout as delay } from "node:timers/promises";
import type {
  ApiProxyPlanPreview,
  ApiProxySchedulerAction,
  ApiProxySchedulerPlan,
  ApiProxyTargetRecord,
  Instance,
} from "@arriero/core";

import type { ApiProxyProtocolDiagnostic } from "./protocol.js";
import { blockedPlanReason } from "./scheduler.js";

const supportedActionTypes = new Set<ApiProxySchedulerAction["type"]>([
  "start-instance",
  "wait-instance-ready",
  "load-model",
  "wait-model-ready",
  "unload-model",
  "stop-instance",
  "save-slot",
  "restore-slot",
]);

const instanceWaitActionTypes = new Set<ApiProxySchedulerAction["type"]>([
  "wait-instance-ready",
]);

const modelWaitActionTypes = new Set<ApiProxySchedulerAction["type"]>([
  "wait-instance-ready",
  "wait-model-ready",
]);

const defaultOptions = {
  maxPasses: 16,
  instanceReadyTimeoutMs: 120_000,
  modelReadyTimeoutMs: 15 * 60_000,
  blockedClearTimeoutMs: 15 * 60_000,
  pollIntervalMs: 1_000,
};

export type ApiProxyPublicExecutorResult =
  | {
      ok: true;
      preview: ApiProxyPlanPreview;
      executed: ApiProxySchedulerAction["type"][];
    }
  | {
      ok: false;
      diagnostic: ApiProxyProtocolDiagnostic;
    };

export type ApiProxyPublicExecutorInput = {
  target: ApiProxyTargetRecord;
  initialPreview: ApiProxyPlanPreview;
  getInstance: (instanceId: string) => Instance | null;
  startupTimeoutMs?: (instance: Instance) => number | undefined;
  startInstance: (instance: Instance) => unknown | Promise<unknown>;
  describeStartFailure?:
    | ((instance: Instance) => Promise<string | null> | string | null)
    | undefined;
  loadModel: (instance: Instance, model: string) => Promise<void>;
  unloadModel?:
    | ((instance: Instance, model: string) => Promise<void>)
    | undefined;
  stopInstance?:
    | ((instance: Instance) => unknown | Promise<unknown>)
    | undefined;
  saveSlot?:
    | ((instance: Instance, slotId: number, targetId: string) => Promise<void>)
    | undefined;
  restoreSlot?:
    | ((instance: Instance, slotId: number, targetId: string) => Promise<void>)
    | undefined;
  onRestoreSlotFailed?:
    | ((
        targetId: string,
        slotId: number,
        message: string,
      ) => void | Promise<void>)
    | undefined;
  getPlanPreview: (targetId: string) => Promise<ApiProxyPlanPreview>;
  assertPlan?: ((plan: ApiProxySchedulerPlan) => void) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  signal?: AbortSignal | undefined;
  options?: Partial<typeof defaultOptions> | undefined;
};

function readinessActions(preview: ApiProxyPlanPreview) {
  return preview.plan.actions.filter(
    (action) => action.type !== "route-request",
  );
}

function firstReadinessAction(preview: ApiProxyPlanPreview) {
  return readinessActions(preview)[0] ?? null;
}

function actionSummary(actions: ApiProxySchedulerAction[]) {
  return actions
    .slice(0, 6)
    .map((action) => `${action.type}:${action.targetId}`)
    .join(", ");
}

function blockedDiagnostic(preview: ApiProxyPlanPreview) {
  return {
    status: 503,
    code: "arriero_proxy_plan_blocked",
    param: "model",
    message: `Cannot route proxy target ${
      preview.plan.requestedTargetId ?? "unknown"
    }: ${blockedPlanReason(preview.plan)}.`,
  } satisfies ApiProxyProtocolDiagnostic;
}

function unsupportedDiagnostic(action: ApiProxySchedulerAction) {
  return {
    status: 503,
    code: "arriero_proxy_action_unsupported",
    param: "model",
    message: `Proxy MVP cannot execute scheduler action ${action.type} for target ${action.targetId}.`,
  } satisfies ApiProxyProtocolDiagnostic;
}

function missingInstanceDiagnostic(action: ApiProxySchedulerAction) {
  return {
    status: 503,
    code: "arriero_proxy_instance_not_found",
    param: "model",
    message: `Scheduler action ${action.type} points to missing instance ${action.instanceId}.`,
  } satisfies ApiProxyProtocolDiagnostic;
}

function targetNotReadyDiagnostic(
  target: ApiProxyTargetRecord,
  actions: ApiProxySchedulerAction[],
  detail: string,
) {
  return {
    status: 503,
    code: "arriero_proxy_target_not_ready",
    param: "model",
    message: `Proxy target ${target.name} is not ready: ${detail}. Remaining action(s): ${actionSummary(
      actions,
    )}.`,
  } satisfies ApiProxyProtocolDiagnostic;
}

export function canceledReadiness(
  target: ApiProxyTargetRecord,
  preview: ApiProxyPlanPreview,
): ApiProxyPublicExecutorResult {
  return {
    ok: false,
    diagnostic: targetNotReadyDiagnostic(
      target,
      readinessActions(preview),
      "request canceled",
    ),
  };
}

function upstreamDiagnostic(target: ApiProxyTargetRecord, message: string) {
  return {
    status: 502,
    code: "arriero_proxy_upstream_error",
    param: "model",
    message: `Proxy target ${target.name} failed during MVP execution: ${message}`,
  } satisfies ApiProxyProtocolDiagnostic;
}

function startFailedDiagnostic(
  target: ApiProxyTargetRecord,
  instanceId: string,
  reason: string,
) {
  return {
    status: 502,
    code: "arriero_proxy_instance_start_failed",
    param: "model",
    message: `Proxy target ${target.name} could not start instance ${instanceId}: ${reason}`,
  } satisfies ApiProxyProtocolDiagnostic;
}

async function waitForPlanChange(input: {
  target: ApiProxyTargetRecord;
  action: ApiProxySchedulerAction;
  blockedActionTypes: Set<ApiProxySchedulerAction["type"]>;
  timeoutMs: number;
  waitForPoll: () => Promise<boolean>;
  signal: AbortSignal | undefined;
  getPlanPreview: (targetId: string) => Promise<ApiProxyPlanPreview>;
}): Promise<
  | { ok: true; preview: ApiProxyPlanPreview }
  | { ok: false; diagnostic: ApiProxyProtocolDiagnostic }
> {
  const startedAt = Date.now();

  while (!input.signal?.aborted && Date.now() - startedAt <= input.timeoutMs) {
    const preview = await input.getPlanPreview(input.target.id);
    if (input.signal?.aborted) break;
    if (!preview.plan.ok) {
      return { ok: false, diagnostic: blockedDiagnostic(preview) };
    }

    const action = firstReadinessAction(preview);
    if (!action || !input.blockedActionTypes.has(action.type)) {
      return { ok: true, preview };
    }

    if (!(await input.waitForPoll())) break;
  }

  return {
    ok: false,
    diagnostic: targetNotReadyDiagnostic(
      input.target,
      [input.action],
      input.signal?.aborted
        ? "request canceled"
        : `timed out waiting for ${input.action.type}`,
    ),
  };
}

async function waitForPlanUnblock(input: {
  preview: ApiProxyPlanPreview;
  targetId: string;
  timeoutMs: number;
  waitForPoll: () => Promise<boolean>;
  getPlanPreview: (targetId: string) => Promise<ApiProxyPlanPreview>;
}): Promise<ApiProxyPlanPreview> {
  let current = input.preview;
  const startedAt = Date.now();
  while (!current.plan.ok && Date.now() - startedAt <= input.timeoutMs) {
    if (!(await input.waitForPoll())) break;
    current = await input.getPlanPreview(input.targetId);
  }
  return current;
}

export async function executeApiProxyPublicMvpPlan(
  input: ApiProxyPublicExecutorInput,
): Promise<ApiProxyPublicExecutorResult> {
  const options = { ...defaultOptions, ...input.options };
  const { signal } = input;
  const waitForPoll = async () => {
    if (signal?.aborted) return false;
    try {
      if (input.sleep) await input.sleep(options.pollIntervalMs);
      else await delay(options.pollIntervalMs, undefined, { signal });
    } catch (error) {
      if (
        signal?.aborted &&
        error instanceof Error &&
        error.name === "AbortError"
      )
        return false;
      throw error;
    }
    return !signal?.aborted;
  };
  let rejection: { error: unknown } | undefined;
  const acceptPlan = (next: ApiProxyPlanPreview) => {
    try {
      input.assertPlan?.(next.plan);
    } catch (error) {
      rejection = { error };
      throw error;
    }
    return next;
  };
  let preview = acceptPlan(input.initialPreview);
  const getPlanPreview = async (targetId: string) =>
    signal?.aborted
      ? preview
      : acceptPlan(await input.getPlanPreview(targetId));
  const startedInstanceIds = new Set<string>();
  const executed: ApiProxySchedulerAction["type"][] = [];

  for (let pass = 0; pass < options.maxPasses; pass += 1) {
    if (!preview.plan.ok) {
      preview = await waitForPlanUnblock({
        preview,
        targetId: input.target.id,
        timeoutMs: options.blockedClearTimeoutMs,
        waitForPoll,
        getPlanPreview,
      });
      if (!preview.plan.ok) {
        return { ok: false, diagnostic: blockedDiagnostic(preview) };
      }
    }

    if (signal?.aborted) {
      return canceledReadiness(input.target, preview);
    }
    const action = firstReadinessAction(preview);
    if (!action) {
      return { ok: true, preview, executed };
    }

    if (!supportedActionTypes.has(action.type)) {
      return { ok: false, diagnostic: unsupportedDiagnostic(action) };
    }

    if (!action.instanceId) {
      return { ok: false, diagnostic: missingInstanceDiagnostic(action) };
    }

    const instance = input.getInstance(action.instanceId);
    if (!instance) {
      return { ok: false, diagnostic: missingInstanceDiagnostic(action) };
    }

    executed.push(action.type);
    try {
      switch (action.type) {
        case "start-instance": {
          if (startedInstanceIds.has(action.instanceId)) {
            const reason =
              (await input.describeStartFailure?.(instance)) ??
              "it exited immediately after starting";
            return {
              ok: false,
              diagnostic: startFailedDiagnostic(
                input.target,
                action.instanceId,
                reason,
              ),
            };
          }
          startedInstanceIds.add(action.instanceId);
          await input.startInstance(instance);
          preview = await getPlanPreview(input.target.id);
          break;
        }
        case "wait-instance-ready": {
          const waited = await waitForPlanChange({
            target: input.target,
            action,
            blockedActionTypes: instanceWaitActionTypes,
            timeoutMs:
              input.startupTimeoutMs?.(instance) ??
              options.instanceReadyTimeoutMs,
            waitForPoll,
            signal,
            getPlanPreview,
          });
          if (!waited.ok) return waited;
          preview = waited.preview;
          break;
        }
        case "load-model":
          if (!action.model) {
            return { ok: false, diagnostic: unsupportedDiagnostic(action) };
          }
          await input.loadModel(instance, action.model);
          preview = await getPlanPreview(input.target.id);
          break;
        case "unload-model":
          if (!input.unloadModel || !action.model) {
            return { ok: false, diagnostic: unsupportedDiagnostic(action) };
          }
          await input.unloadModel(instance, action.model);
          preview = await getPlanPreview(input.target.id);
          break;
        case "stop-instance":
          if (!input.stopInstance) {
            return { ok: false, diagnostic: unsupportedDiagnostic(action) };
          }
          await input.stopInstance(instance);
          preview = await getPlanPreview(input.target.id);
          break;
        case "save-slot":
          if (!input.saveSlot || action.slotId === null) {
            return { ok: false, diagnostic: unsupportedDiagnostic(action) };
          }
          await input.saveSlot(instance, action.slotId, action.targetId);
          preview = await getPlanPreview(input.target.id);
          break;
        case "restore-slot": {
          if (!input.restoreSlot || action.slotId === null) {
            return { ok: false, diagnostic: unsupportedDiagnostic(action) };
          }
          try {
            await input.restoreSlot(instance, action.slotId, action.targetId);
          } catch (error) {
            if (!input.onRestoreSlotFailed) throw error;
            await input.onRestoreSlotFailed(
              action.targetId,
              action.slotId,
              (error as Error).message,
            );
          }
          preview = await getPlanPreview(input.target.id);
          break;
        }
        case "wait-model-ready": {
          const waited = await waitForPlanChange({
            target: input.target,
            action,
            blockedActionTypes: modelWaitActionTypes,
            timeoutMs:
              input.startupTimeoutMs?.(instance) ?? options.modelReadyTimeoutMs,
            waitForPoll,
            signal,
            getPlanPreview,
          });
          if (!waited.ok) return waited;
          preview = waited.preview;
          break;
        }
      }
    } catch (error) {
      if (rejection) throw rejection.error;
      return {
        ok: false,
        diagnostic: upstreamDiagnostic(input.target, (error as Error).message),
      };
    }
  }

  return {
    ok: false,
    diagnostic: targetNotReadyDiagnostic(
      input.target,
      readinessActions(preview),
      `executor exceeded ${options.maxPasses} planning passes`,
    ),
  };
}
