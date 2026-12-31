import { performance } from "node:perf_hooks";

import type { Instance, InstanceHealthSummary } from "@arriero/core";

import { logger } from "../logger.js";
import { getInstanceHealthSummary } from "../process/health-summary.js";

type Entry = { at: number; value: InstanceHealthSummary };

const cache = new Map<string, Entry>();
type Pending = Pick<Instance, "pid" | "status"> & {
  task: Promise<InstanceHealthSummary>;
  startedAt: number;
};
const pending = new Map<string, Pending>();

const SLOW_HEALTH_MS = 250;

function sameProcess(
  a: Pick<Instance, "pid" | "status">,
  b: Pick<Instance, "pid" | "status">,
) {
  return a.pid === b.pid && a.status === b.status;
}

function computeAndStore(instance: Instance, peers: Instance[]): Pending {
  const key = instance.name;
  const existing = pending.get(key);
  if (existing && sameProcess(instance, existing)) {
    return existing;
  }
  const task: Promise<InstanceHealthSummary> = getInstanceHealthSummary(
    instance,
    {
      peers,
      checkStartAvailability: false,
    },
  )
    .then((value) => {
      if (pending.get(key)?.task !== task) return value;
      const previous = cache.get(key);
      if (previous && previous.value.status !== value.status) {
        logger.info(
          {
            instanceId: key,
            from: previous.value.status,
            to: value.status,
            reason: value.reason,
          },
          "instance health status changed",
        );
      }
      cache.set(key, { at: performance.now(), value });
      return value;
    })
    .finally(() => {
      if (pending.get(key)?.task === task) pending.delete(key);
    });
  const started: Pending = {
    task,
    startedAt: performance.now(),
    pid: instance.pid,
    status: instance.status,
  };
  pending.set(key, started);
  return started;
}

async function settledPromptly(
  instanceId: string,
  { task, startedAt }: Pending,
): Promise<InstanceHealthSummary | null> {
  let slow = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    const remaining = SLOW_HEALTH_MS - (performance.now() - startedAt);
    timer = setTimeout(
      () => {
        slow = true;
        resolve(null);
      },
      Math.max(0, remaining),
    );
  });
  task.catch((error: unknown) => {
    if (slow) {
      logger.warn({ instanceId, err: error }, "slow instance health failed");
    }
  });
  try {
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export type ResidencyFreshness = "cached" | "prompt" | "live";

export async function getResidencyHealth(
  instance: Instance,
  peers: Instance[],
  freshness: ResidencyFreshness = "cached",
): Promise<InstanceHealthSummary> {
  const cached = cache.get(instance.name)?.value;
  const known =
    cached && sameProcess(instance, cached.runtime) ? cached : undefined;
  if (known && freshness === "cached") {
    return known;
  }
  const started = computeAndStore(instance, peers);
  if (known && freshness === "prompt") {
    return (await settledPromptly(instance.name, started)) ?? known;
  }
  return started.task;
}

export function forgetResidencyHealth(instanceId: string): void {
  cache.delete(instanceId);
  pending.delete(instanceId);
}

export async function refreshResidencyHealth(
  instances: Instance[],
  peers: Instance[],
): Promise<void> {
  await Promise.all(
    instances.map((instance) =>
      settledPromptly(instance.name, computeAndStore(instance, peers)),
    ),
  );
  const active = new Set(instances.map((instance) => instance.name));
  for (const name of [...cache.keys()]) {
    if (!active.has(name)) {
      cache.delete(name);
    }
  }
}

export function resetResidencyHealthCache(): void {
  cache.clear();
  pending.clear();
}
