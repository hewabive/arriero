import { performance } from "node:perf_hooks";

import type { Instance, InstanceHealthSummary } from "@arriero/core";

import { logger } from "../logger.js";
import { getInstanceHealthSummary } from "../process/health-summary.js";

type Probe = Pick<Instance, "pid" | "status"> & { startedAt: number };

export type ResidencyReading = Probe & { health: InstanceHealthSummary };

type Pending = Probe & { task: Promise<ResidencyReading> };

const cache = new Map<string, ResidencyReading>();
const pending = new Map<string, Pending>();
const forgottenAt = new Map<string, number>();

const SLOW_HEALTH_MS = 250;

function sameProcess(
  a: Pick<Instance, "pid" | "status">,
  b: Pick<Instance, "pid" | "status">,
) {
  return a.pid === b.pid && a.status === b.status;
}

export function residencyReadingSuperseded(
  instance: Instance,
  reading: ResidencyReading,
): boolean {
  return (
    !sameProcess(instance, reading) ||
    reading.startedAt < (forgottenAt.get(instance.name) ?? -Infinity)
  );
}

export async function readInstanceHealth(
  instance: Instance,
  options: Parameters<typeof getInstanceHealthSummary>[1],
): Promise<ResidencyReading> {
  const { pid, status } = instance;
  const startedAt = performance.now();
  const health = await getInstanceHealthSummary(instance, options);
  return { pid, status, startedAt, health };
}

function computeAndStore(
  instance: Instance,
  peers: Instance[],
  startedAfter = -Infinity,
): Pending {
  const key = instance.name;
  const existing = pending.get(key);
  if (
    existing &&
    sameProcess(instance, existing) &&
    existing.startedAt >= startedAfter
  ) {
    return existing;
  }
  const startedAt = performance.now();
  const task: Promise<ResidencyReading> = readInstanceHealth(instance, {
    peers,
    checkStartAvailability: false,
  })
    .then((reading) => {
      if (pending.get(key)?.task !== task) return reading;
      const previous = cache.get(key)?.health;
      const { health } = reading;
      if (previous && previous.status !== health.status) {
        logger.info(
          {
            instanceId: key,
            from: previous.status,
            to: health.status,
            reason: health.reason,
          },
          "instance health status changed",
        );
      }
      cache.set(key, reading);
      return reading;
    })
    .finally(() => {
      if (pending.get(key)?.task === task) pending.delete(key);
    });
  const started: Pending = {
    task,
    startedAt,
    pid: instance.pid,
    status: instance.status,
  };
  pending.set(key, started);
  return started;
}

async function settledPromptly(
  instanceId: string,
  { task, startedAt }: Pending,
): Promise<ResidencyReading | null> {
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

function knownReading(instance: Instance): ResidencyReading | undefined {
  const cached = cache.get(instance.name);
  return cached && sameProcess(instance, cached) ? cached : undefined;
}

export function knownResidencyHealth(
  instance: Instance,
): InstanceHealthSummary | undefined {
  return knownReading(instance)?.health;
}

export type ResidencyFreshness = "cached" | "prompt" | "live";

export async function getResidencyHealth(
  instance: Instance,
  peers: Instance[],
  freshness: ResidencyFreshness = "cached",
  startedAfter = -Infinity,
): Promise<ResidencyReading> {
  const known = knownReading(instance);
  if (known && freshness === "cached") {
    return known;
  }
  const started = computeAndStore(instance, peers, startedAfter);
  if (known && freshness === "prompt") {
    return (await settledPromptly(instance.name, started)) ?? known;
  }
  return started.task;
}

export function forgetResidencyHealth(instanceId: string): void {
  cache.delete(instanceId);
  pending.delete(instanceId);
  forgottenAt.set(instanceId, performance.now());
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
  forgottenAt.clear();
}
