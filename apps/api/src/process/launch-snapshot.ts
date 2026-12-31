import {
  EngineInstallationIdentitySchema,
  type EngineInstallationIdentity,
  engineDescriptor,
  instanceHttpAddress,
  InstanceNumaSchema,
  type Instance,
  type InstanceArgs,
  type InstanceNuma,
  type RpcWorkerRef,
} from "@arriero/core";
import { dirname, resolve } from "node:path";

import { config } from "../config.js";
import { instanceWorkingDirectory } from "../instances/working-directory.js";
import {
  configuredLaunch,
  ConfiguredRunSchema,
  type ConfiguredRun,
} from "./configured-launch.js";
import { engineArgvBuilder } from "./argv.js";

function argIsSet(args: InstanceArgs, key: string): boolean {
  const value = args[key];
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return true;
}

export function managedSlotSavePath(instance: Instance): string | null {
  if (!engineDescriptor(instance.kind).launch.injectSlotSavePath) {
    return null;
  }
  if (argIsSet(instance.args, "--models-preset")) {
    return null;
  }
  if (argIsSet(instance.args, "--slot-save-path")) {
    return null;
  }
  return resolve(config.slotsDir, instance.name);
}

export function managedPortArgs(instance: Instance): InstanceArgs {
  const portArgKeys = engineDescriptor(instance.kind).http.portArgKeys;
  const portKey = portArgKeys[0];
  if (!portKey || portArgKeys.some((key) => argIsSet(instance.args, key))) {
    return {};
  }
  const address = instanceHttpAddress(instance);
  return address ? { [portKey]: String(address.port) } : {};
}

function effectiveLaunchArgs(instance: Instance): InstanceArgs {
  const engineArgs =
    instance.engineConfig?.type === "ktransformers"
      ? {
          "--model-path": instance.engineConfig.model,
          "--kt-weight-path": instance.engineConfig.cpuWeights,
          "--kt-method": instance.engineConfig.method,
          ...(instance.engineConfig.servedModelName
            ? { "--served-model-name": instance.engineConfig.servedModelName }
            : {}),
        }
      : {};
  const slotSavePath = managedSlotSavePath(instance);
  return {
    ...engineArgs,
    ...managedPortArgs(instance),
    ...instance.args,
    ...(slotSavePath ? { "--slot-save-path": slotSavePath } : {}),
  };
}

export type LaunchSnapshot = {
  installation?: EngineInstallationIdentity;
  configured?: ConfiguredRun;
  binaryPath: string;
  cliArgs: string[];
  env: Record<string, string>;
  cwd: string;
  numa: InstanceNuma | null;
  rpcWorkers: RpcWorkerRef[];
};

export function buildLaunchSnapshot(instance: Instance): LaunchSnapshot {
  const snapshot = resolveLaunchSnapshot(instance);
  if (!snapshot)
    throw new Error(
      "Invalid OpenAI server configuration. Check the engine definition and arguments.",
    );
  return snapshot;
}

function resolveLaunchSnapshot(instance: Instance): LaunchSnapshot | null {
  if (instance.kind === "openai-server") {
    const launch = configuredLaunch(instance);
    if (!launch) return null;
    return {
      ...launch,
      env: { ...instance.env },
      numa: instance.numa ?? null,
      rpcWorkers: [],
    };
  }
  const launchDescriptor = engineDescriptor(instance.kind).launch;
  const buildArgv = engineArgvBuilder(launchDescriptor.argv);
  const pythonModule = launchDescriptor.pythonModule;
  return {
    binaryPath: pythonModule
      ? resolve(
          dirname(instance.binaryPath),
          process.platform === "win32" ? "python.exe" : "python",
        )
      : instance.binaryPath,
    cliArgs: buildArgv(effectiveLaunchArgs(instance), [
      ...(pythonModule ? ["-m", pythonModule] : launchDescriptor.argvPrefix),
      ...(instance.positionalArgs ?? []),
    ]),
    env: { ...instance.env },
    cwd: instanceWorkingDirectory(instance),
    numa: instance.numa ?? null,
    rpcWorkers: instance.rpcWorkers,
  };
}

export function launchStopGraceMs(snapshot: LaunchSnapshot | null) {
  const shutdown = snapshot?.configured?.shutdown;
  return shutdown && shutdown.gracePeriodSeconds * 1000;
}

export function serializeLaunchSnapshot(snapshot: LaunchSnapshot): string {
  return JSON.stringify(snapshot);
}

export function parseLaunchSnapshot(
  raw: string | null | undefined,
): LaunchSnapshot | null {
  if (!raw) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Partial<LaunchSnapshot>;
    if (typeof value.binaryPath !== "string" || !Array.isArray(value.cliArgs)) {
      return null;
    }
    const configured =
      value.configured === undefined
        ? undefined
        : ConfiguredRunSchema.parse(value.configured);
    const installation = EngineInstallationIdentitySchema.safeParse(
      value.installation,
    );
    return {
      ...(configured ? { configured } : {}),
      ...(installation.success ? { installation: installation.data } : {}),
      binaryPath: value.binaryPath,
      cliArgs: value.cliArgs.map(String),
      env:
        value.env && typeof value.env === "object" && !Array.isArray(value.env)
          ? (value.env as Record<string, string>)
          : {},
      cwd:
        typeof value.cwd === "string" ? value.cwd : dirname(value.binaryPath),
      numa: InstanceNumaSchema.safeParse(value.numa).data ?? null,
      rpcWorkers: Array.isArray(value.rpcWorkers) ? value.rpcWorkers : [],
    };
  } catch {
    return null;
  }
}

function sameNuma(left: InstanceNuma | null, right: InstanceNuma | null) {
  if (left === null || right === null) {
    return left === right;
  }
  if (left.mode === "bind") {
    return right.mode === "bind" && left.node === right.node;
  }
  return (
    right.mode === "interleave" &&
    sameStringArray(left.nodes.map(String), right.nodes.map(String))
  );
}

export function sameStringArray(left: string[], right: string[]) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function sameRecord(
  left: Record<string, string>,
  right: Record<string, string>,
) {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    sameStringArray(leftKeys, rightKeys) &&
    leftKeys.every((key) => left[key] === right[key])
  );
}

export function hasLaunchSnapshotDrift(
  instance: Instance,
  snapshot: LaunchSnapshot,
): boolean {
  const current = resolveLaunchSnapshot(instance);
  if (!current) return true;
  return (
    current.configured?.fingerprint !== snapshot.configured?.fingerprint ||
    current.configured?.model !== snapshot.configured?.model ||
    current.binaryPath !== snapshot.binaryPath ||
    current.cwd !== snapshot.cwd ||
    !sameNuma(current.numa, snapshot.numa) ||
    !sameStringArray(current.cliArgs, snapshot.cliArgs) ||
    !sameRecord(current.env, snapshot.env) ||
    !sameRpcWorkers(current.rpcWorkers, snapshot.rpcWorkers)
  );
}

function sameRpcWorkers(left: RpcWorkerRef[], right: RpcWorkerRef[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (ref, index) =>
        ref.nodeId === right[index]?.nodeId &&
        ref.instanceName === right[index]?.instanceName,
    )
  );
}
