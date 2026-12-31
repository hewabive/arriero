import {
  engineDescriptor,
  type Instance,
  type InstanceArgs,
} from "@arriero/core";

import { instanceBaseUrl, rpcWorkerEndpoint } from "../instances/endpoint.js";
import { definitionFor } from "../instances/engine-definitions.js";
import type { ConfiguredRun } from "./configured-launch.js";
import { parseLaunchSnapshot, type LaunchSnapshot } from "./launch-snapshot.js";
import { latestProcessRun } from "./runs-repository.js";

type RuntimeEndpointRun = {
  status: string;
  launchSnapshot: string | null;
};

type RuntimeEndpointInstance = Pick<Instance, "name" | "kind" | "args">;

const activeEndpointStatuses = new Set([
  "starting",
  "running",
  "stopping",
  "stale",
]);

function snapshotArg(
  cliArgs: readonly string[],
  keys: readonly string[],
): string | undefined {
  const keySet = new Set(keys);
  let value: string | undefined;
  for (let index = 0; index < cliArgs.length; index += 1) {
    if (keySet.has(cliArgs[index] ?? "")) {
      value = cliArgs[index + 1];
    }
  }
  return value;
}

function replaceArgGroup(
  args: InstanceArgs,
  cliArgs: readonly string[],
  keys: readonly string[],
) {
  if (keys.length === 0) {
    return;
  }
  for (const key of keys) {
    delete args[key];
  }
  const value = snapshotArg(cliArgs, keys);
  const canonicalKey = keys[0];
  if (value !== undefined && canonicalKey) {
    args[canonicalKey] = value;
  }
}

function instanceWithLaunchEndpoint<T extends RuntimeEndpointInstance>(
  instance: T,
  snapshot: LaunchSnapshot,
): T {
  if (snapshot.configured) {
    const { host, port } = snapshot.configured;
    return {
      ...instance,
      args: { ...instance.args, "--host": host, "--port": port },
    };
  }
  const http = engineDescriptor(instance.kind).http;
  const args = { ...instance.args };
  replaceArgGroup(args, snapshot.cliArgs, http.hostArgKeys);
  replaceArgGroup(args, snapshot.cliArgs, http.portArgKeys);
  replaceArgGroup(args, snapshot.cliArgs, http.apiPrefixArgKeys);
  return { ...instance, args };
}

export function runtimeEndpointInstance<T extends RuntimeEndpointInstance>(
  instance: T,
  run: RuntimeEndpointRun | null = latestProcessRun(instance.name),
): T {
  const snapshot = activeLaunchSnapshot(instance.name, run);
  return snapshot ? instanceWithLaunchEndpoint(instance, snapshot) : instance;
}

export function activeLaunchSnapshot(
  instanceName: string,
  run: RuntimeEndpointRun | null = latestProcessRun(instanceName),
): LaunchSnapshot | null {
  if (!run || !activeEndpointStatuses.has(run.status)) {
    return null;
  }
  return parseLaunchSnapshot(run.launchSnapshot);
}

type ConfiguredPolicy = Pick<
  ConfiguredRun,
  "memory" | "model" | "health" | "concurrencyLimit"
>;

export function configuredPolicy(instance: Instance): ConfiguredPolicy | null {
  const engine = instance.engineConfig;
  if (engine?.type !== "openai-server") return null;
  const active = activeLaunchSnapshot(instance.name)?.configured;
  if (active) return active;
  const definition = definitionFor(engine);
  return (
    definition && {
      memory: instance.memory,
      model: engine.servedModelName ?? null,
      health: definition.health,
      concurrencyLimit: definition.concurrencyLimit,
    }
  );
}

export function residentMemory(instance: Instance) {
  return configuredPolicy(instance)?.memory ?? instance.memory;
}

export function runtimeInstanceBaseUrl(
  instance: RuntimeEndpointInstance,
  run?: RuntimeEndpointRun | null,
): string {
  return instanceBaseUrl(
    run === undefined
      ? runtimeEndpointInstance(instance)
      : runtimeEndpointInstance(instance, run),
  );
}

export function runtimeRpcWorkerEndpoint(
  instance: RuntimeEndpointInstance,
  run?: RuntimeEndpointRun | null,
): { host: string; port: number } | null {
  return rpcWorkerEndpoint(
    run === undefined
      ? runtimeEndpointInstance(instance)
      : runtimeEndpointInstance(instance, run),
  );
}
