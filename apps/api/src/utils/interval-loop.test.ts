import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import {
  activeIntervalPasses,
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
