import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";

export async function until(condition: () => boolean, message?: string) {
  const deadline = performance.now() + 4000;
  while (!condition() && performance.now() < deadline) await pause(10);
  assert.ok(condition(), message);
}
