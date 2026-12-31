import assert from "node:assert/strict";
import { test } from "node:test";

import { supervisor } from "../process/supervisor.js";
import { writeFixture } from "./fixture.js";
import { qualify, shutdown } from "./run.js";

test(
  "a forced kill cleans up but fails both graceful shutdown checks",
  { skip: process.platform === "win32" },
  async (t) => {
    t.after(shutdown);
    const stop = supervisor.stop.bind(supervisor);
    t.mock.method(
      supervisor,
      "stop",
      (id: string, reason: Parameters<typeof stop>[1]) => stop(id, reason, 100),
    );
    const report = await qualify(
      writeFixture(true),
      AbortSignal.timeout(30_000),
    );
    assert.equal(report.shutdownVerified, false);
    for (const outcome of Object.values(report.stops)) {
      assert.ok(outcome?.cleanedUp);
      assert.equal(outcome.graceful, false);
      assert.equal(outcome.exitCode, null);
      assert.equal(outcome.signal, "SIGKILL");
      assert.equal(outcome.escalated, true);
    }
  },
);
