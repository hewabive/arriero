let paused = false;
let active = 0;

export function pauseIntervalLoops(value: boolean) {
  paused = value;
}

export function activeIntervalPasses(): number {
  return active;
}

type IntervalPass = (draining: boolean) => Promise<unknown>;

type IntervalLoopOptions = {
  intervalMs: number;
  immediate?: boolean;
  duringDrain?: () => boolean;
  onError?: ((error: unknown) => void) | undefined;
};

export type AsyncIntervalLoop = { runNow: () => void; stop: () => void };

export function startAsyncIntervalLoop(
  pass: IntervalPass,
  options: IntervalLoopOptions,
): () => void {
  return createAsyncIntervalLoop(pass, options).stop;
}

export function createAsyncIntervalLoop(
  pass: IntervalPass,
  options: IntervalLoopOptions,
): AsyncIntervalLoop {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
    return { runNow: () => undefined, stop: () => undefined };
  }

  let running = false;
  let rerun = false;
  let stopped = false;
  const tick = () => {
    if (running || stopped || (paused && !options.duringDrain?.())) {
      return;
    }
    running = true;
    active++;
    void pass(paused)
      .catch((error) => options.onError?.(error))
      .finally(() => {
        active--;
        running = false;
        if (rerun) {
          rerun = false;
          tick();
        }
      });
  };

  if (options.immediate) {
    tick();
  }
  const timer = setInterval(tick, options.intervalMs);
  timer.unref?.();
  return {
    runNow: () => {
      if (running) rerun = true;
      else tick();
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
