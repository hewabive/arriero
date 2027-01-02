export async function waitUnlessStopped(
  pending: Promise<void>,
  stopSignal: AbortSignal | undefined,
): Promise<void> {
  if (!stopSignal) return pending;
  let onStop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => {
    onStop = () => resolve();
  });
  stopSignal.addEventListener("abort", onStop, { once: true });
  if (stopSignal.aborted) {
    onStop();
  }
  try {
    await Promise.race([pending, stopped]);
  } finally {
    stopSignal.removeEventListener("abort", onStop);
  }
}
