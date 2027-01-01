import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  activeIntervalPasses,
  createAsyncIntervalLoop,
  pauseIntervalLoops,
  startAsyncIntervalLoop,
} from "./interval-loop.js";

test("maintenance pause leaves the running pass visible and prevents new passes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let finish!: () => void;
  let starts = 0;
  const stop = startAsyncIntervalLoop(
    () => {
      starts++;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    { intervalMs: 20, immediate: true },
  );
  t.after(() => {
    stop();
    pauseIntervalLoops(false);
  });
  pauseIntervalLoops(true);
  assert.equal(activeIntervalPasses(), 1);
  finish();
  await yieldTurn();
  assert.equal(activeIntervalPasses(), 0);
  t.mock.timers.tick(80);
  assert.equal(starts, 1);
  pauseIntervalLoops(false);
  t.mock.timers.tick(20);
  assert.equal(starts, 2);
  finish();
  await yieldTurn();
  assert.equal(activeIntervalPasses(), 0);
});

test("an early run never overlaps a pass and stays off after stop", async () => {
  const finish: Array<() => void> = [];
  const loop = createAsyncIntervalLoop(
    () => new Promise<void>((resolve) => finish.push(resolve)),
    { intervalMs: 60_000 },
  );
  loop.runNow();
  loop.runNow();
  loop.runNow();
  assert.equal(finish.length, 1);
  finish[0]?.();
  await yieldTurn();
  assert.equal(finish.length, 2);
  loop.runNow();
  loop.stop();
  finish[1]?.();
  await yieldTurn();
  loop.runNow();
  assert.equal(finish.length, 2);
  assert.equal(activeIntervalPasses(), 0);
});
