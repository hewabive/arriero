import { waitUnlessStopped } from "../utils/wait-unless-stopped.js";

type Release = () => void;

export class SwapTurnAbortedError extends Error {}

export class DomainSwapCoordinator {
  private tails = new Map<string, Promise<void>>();

  async run<T>(
    domains: string[],
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const keys = [...new Set(domains)].sort();
    const releases: Release[] = [];
    try {
      for (const key of keys) {
        const prior = this.tails.get(key) ?? Promise.resolve();
        let release!: Release;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.tails.set(key, held);
        await (signal ? waitUnlessStopped(prior, signal) : prior);
        if (signal?.aborted) {
          void prior.then(release);
          throw new SwapTurnAbortedError("request stopped before its swap");
        }
        releases.push(release);
      }
      return await fn();
    } finally {
      for (const release of releases) {
        release();
      }
    }
  }
}

export const domainSwapCoordinator = new DomainSwapCoordinator();
