import {
  engineDescriptor,
  isActiveProcessStatus,
  type Instance,
  type InstanceKind,
  type ProcessEvent,
  type RuntimeState,
} from "@arriero/core";
import { mkdirSync } from "node:fs";
import { EventEmitter } from "node:events";

import { identifyInstallation } from "../engine-installation/identity.js";
import { config } from "../config.js";
import {
  instanceCgroupDir,
  instanceCgroupExists,
  removeNumaCgroup,
  resolveNumaLaunch,
} from "../numa/index.js";
import { configuredEnvironment } from "./configured-environment.js";
import { probeRequestLogGrammar } from "./log-filter.js";
import { runLogPaths } from "./log-paths.js";
import type { LinuxShutdownTree } from "./linux-shutdown-tree.js";
import {
  buildLaunchSnapshot,
  launchStopGraceMs,
  parseLaunchSnapshot,
  type LaunchSnapshot,
  managedSlotSavePath,
  serializeLaunchSnapshot,
} from "./launch-snapshot.js";
import {
  ProcessPreflightError,
  validateInstancePreflight,
} from "./preflight.js";
import {
  shutdownSupervisedChildren,
  SupervisedChild,
  type SupervisedShutdownResult,
} from "./supervised-child.js";
import {
  createProcessRun,
  openProcessRunForInstance,
  updateProcessRun,
  type ProcessRun,
  type ProcessStopReason,
} from "./runs-repository.js";

type ProcessState = RuntimeState;

export class InstanceLifecycleConflictError extends Error {}

export function managedSignalPid(
  kind: InstanceKind,
  pid: number,
  platform: NodeJS.Platform = process.platform,
) {
  return platform !== "win32" &&
    engineDescriptor(kind).processTree.policy === "all-descendants"
    ? -pid
    : pid;
}

const ENGINE_CACHE_ENV: Record<
  InstanceKind,
  { name: string; dir: string } | null
> = {
  "llama-server": null,
  "rpc-worker": null,
  "openai-server": null,
  vllm: { name: "VLLM_CACHE_ROOT", dir: config.vllmCacheDir },
  sglang: null,
  ktransformers: null,
};

export function managedProcessEnvironment(
  instance: Instance,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const base =
    instance.kind === "openai-server" ? configuredEnvironment(parent) : parent;
  const env = { ...base, ...instance.env };
  const cacheEnv = ENGINE_CACHE_ENV[instance.kind];
  if (cacheEnv && env[cacheEnv.name] === undefined) {
    env[cacheEnv.name] = cacheEnv.dir;
  }
  return env;
}

function nowIso() {
  return new Date().toISOString();
}

export class ProcessSupervisor extends EventEmitter {
  private readonly processes = new Map<
    string,
    SupervisedChild<ProcessStopReason>
  >();
  private readonly startingInstances = new Map<string, Promise<ProcessState>>();
  private readonly pendingLaunches = new Map<string, number>();
  private readonly deletingInstances = new Set<string>();

  constructor(private readonly preflightValidator = validateInstancePreflight) {
    super();
  }

  getState(instanceId: string): ProcessState | undefined {
    const child = this.processes.get(instanceId);
    if (!child) {
      return undefined;
    }
    return { instanceId, ...child.state() };
  }

  listStates(): ProcessState[] {
    return [...this.processes.keys()]
      .map((instanceId) => this.getState(instanceId))
      .filter((state): state is ProcessState => state !== undefined);
  }

  private assertNotDeleting(id: string) {
    if (this.deletingInstances.has(id)) {
      throw new InstanceLifecycleConflictError(
        `Instance ${id} is being deleted`,
      );
    }
  }

  async withLaunch(id: string, launch: () => Promise<ProcessState>) {
    this.assertNotDeleting(id);
    this.pendingLaunches.set(id, (this.pendingLaunches.get(id) ?? 0) + 1);
    try {
      return await launch();
    } finally {
      const remaining = this.pendingLaunches.get(id)! - 1;
      if (remaining) this.pendingLaunches.set(id, remaining);
      else this.pendingLaunches.delete(id);
    }
  }

  async deleteAfterExit(id: string, remove: () => Promise<boolean>) {
    this.assertNotDeleting(id);
    if (this.pendingLaunches.has(id) || this.startingInstances.has(id)) {
      throw new InstanceLifecycleConflictError(
        `Instance ${id} is starting or restarting`,
      );
    }
    this.deletingInstances.add(id);
    try {
      const child = this.processes.get(id);
      if (child) {
        const graceMs = child.requestStop("delete", 2_000);
        if (!(await this.waitForExit(id, graceMs + 2_500))) {
          throw new InstanceLifecycleConflictError(
            `Timed out stopping ${id} before deletion`,
          );
        }
      }
      const removed = await remove();
      if (removed) this.processes.delete(id);
      return removed;
    } finally {
      this.deletingInstances.delete(id);
    }
  }

  private assertRpcWorkersRunning(instance: Instance): void {
    for (const ref of instance.rpcWorkers) {
      if (ref.nodeId !== null) {
        continue;
      }
      const state = this.processes.get(ref.instanceName);
      if (!state || state.state().status !== "running") {
        throw new Error(
          `RPC worker "${ref.instanceName}" must be running before this instance can start`,
        );
      }
    }
  }

  async start(
    instance: Instance,
    rpcArgs: string[] = [],
  ): Promise<ProcessState> {
    this.assertNotDeleting(instance.name);
    const current = this.processes.get(instance.name);
    if (current && isActiveProcessStatus(current.state().status)) {
      return this.getState(instance.name)!;
    }
    if (openProcessRunForInstance(instance.name)?.shutdownTree) {
      throw new InstanceLifecycleConflictError(
        `Cannot verify worker exit for ${instance.name}`,
      );
    }
    const inFlight = this.startingInstances.get(instance.name);
    if (inFlight) {
      return inFlight;
    }
    const starting = this.launch(instance, rpcArgs).finally(() => {
      this.startingInstances.delete(instance.name);
    });
    this.startingInstances.set(instance.name, starting);
    return starting;
  }

  private createChild(
    instanceName: string,
    kind: InstanceKind,
    cgroupDir: string | null,
    snapshot: LaunchSnapshot | null,
  ) {
    return new SupervisedChild<ProcessStopReason>({
      logLabel: instanceName,
      trackTree:
        process.platform === "linux" &&
        engineDescriptor(kind).processTree.policy === "all-descendants",
      stopGraceMs: launchStopGraceMs(snapshot),
      logGrammar: probeRequestLogGrammar(kind),
      signalPid: (pid) => managedSignalPid(kind, pid),
      updateRun: updateProcessRun,
      onEvent: (type, message) => this.emitEvent(type, instanceName, message),
      onFinalized: () => removeNumaCgroup(cgroupDir),
    });
  }

  private async launch(
    instance: Instance,
    rpcArgs: string[],
  ): Promise<ProcessState> {
    const preflight = await this.preflightValidator(instance);
    if (!preflight.ok) {
      throw new ProcessPreflightError(preflight);
    }
    this.assertRpcWorkersRunning(instance);

    const snapshot = buildLaunchSnapshot(instance);
    snapshot.installation = await identifyInstallation(
      instance.kind,
      instance.binaryPath,
    );
    const slotSavePath = managedSlotSavePath(instance);
    if (slotSavePath) {
      mkdirSync(slotSavePath, { recursive: true });
    }
    const launch = resolveNumaLaunch(instance, snapshot.binaryPath, [
      ...snapshot.cliArgs,
      ...rpcArgs,
    ]);
    const { logPath, rawLogPath } = runLogPaths(
      config.logsDir,
      instance.name,
      Date.now(),
    );

    const child = this.createChild(
      instance.name,
      instance.kind ?? "llama-server",
      launch.cgroupDir,
      snapshot,
    );
    this.processes.set(instance.name, child);
    child.launch(
      {
        binaryPath: launch.binary,
        args: launch.args,
        cwd: snapshot.cwd,
        env: managedProcessEnvironment(instance),
        logPath,
        rawLogPath,
      },
      (input) =>
        createProcessRun({
          instanceId: instance.name,
          launchSnapshot: serializeLaunchSnapshot(snapshot),
          ...input,
        }),
    );

    return this.getState(instance.name)!;
  }

  adopt(
    instance: Instance,
    run: ProcessRun,
    pid: number,
    tree?: LinuxShutdownTree,
  ): ProcessState {
    this.assertNotDeleting(instance.name);
    const current = this.processes.get(instance.name);
    if (current && !current.isTerminal()) {
      return this.getState(instance.name)!;
    }

    const cgroupDir = instanceCgroupExists(instance.name)
      ? instanceCgroupDir(instance.name)
      : null;
    const child = this.createChild(
      instance.name,
      instance.kind ?? "llama-server",
      cgroupDir,
      parseLaunchSnapshot(run.launchSnapshot),
    );
    this.processes.set(instance.name, child);
    child.adopt(
      {
        runId: run.id,
        pid,
        startedAt: run.startedAt,
        logPath: run.logPath,
        rawLogPath: run.rawLogPath,
      },
      tree ? { tree, reason: run.stopReason ?? "crash" } : undefined,
    );

    return this.getState(instance.name)!;
  }

  stop(
    instanceId: string,
    reason: ProcessStopReason,
    timeoutMs?: number,
  ): ProcessState | null {
    const child = this.processes.get(instanceId);
    if (!child) {
      return null;
    }
    child.requestStop(reason, timeoutMs);
    return this.getState(instanceId)!;
  }

  async waitForExit(instanceId: string, timeoutMs?: number) {
    const child = this.processes.get(instanceId);
    return (
      !child || child.waitForExit(timeoutMs ?? child.stopGraceMs() + 2_500)
    );
  }

  shutdownAll(timeoutMs = 10_000): Promise<SupervisedShutdownResult> {
    return shutdownSupervisedChildren(
      this.processes.values(),
      "shutdown",
      timeoutMs,
    );
  }

  async restart(
    instance: Instance,
    rpcArgs: string[],
    stopReason: ProcessStopReason,
  ): Promise<ProcessState> {
    return this.withLaunch(instance.name, async () => {
      const child = this.processes.get(instance.name);
      if (child && !child.isTerminal()) {
        const graceMs = child.requestStop(stopReason, 5_000);
        if (!(await child.waitForExit(graceMs + 2_000)))
          throw new Error(
            "Timed out stopping " + instance.name + " before restart",
          );
      }
      return this.start(instance, rpcArgs);
    });
  }

  private emitEvent(
    type: ProcessEvent["type"],
    instanceId: string,
    message: string,
  ) {
    const event: ProcessEvent = {
      type,
      instanceId,
      message,
      timestamp: nowIso(),
    };
    this.emit("event", event);
    this.emit(`event:${instanceId}`, event);
  }
}

export const supervisor = new ProcessSupervisor();
