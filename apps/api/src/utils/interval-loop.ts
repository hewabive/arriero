let paused = false;
let active = 0;

export function pauseIntervalLoops(value: boolean) {
  paused = value;
}

export function activeIntervalPasses(): number {
  return active;
}

export function startAsyncIntervalLoop(
  pass: () => Promise<unknown>,
  options: {
    intervalMs: number;
    immediate?: boolean;
    onError?: ((error: unknown) => void) | undefined;
  },
): () => void {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
    return () => undefined;
  }

  let running = false;
  const tick = () => {
    if (running || paused) {
      return;
    }
    running = true;
    active++;
    void pass()
      .catch((error) => options.onError?.(error))
      .finally(() => {
        active--;
        running = false;
      });
  };

  if (options.immediate) {
    tick();
  }
  const timer = setInterval(tick, options.intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
