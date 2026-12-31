import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { writeFixture } from "./fixture.js";

for (const target of ["server", "worker"] as const) {
  test(
    "killing a " + target + " fails both graceful shutdown checks and the CLI",
    {
      skip:
        target === "worker"
          ? process.platform !== "linux"
          : process.platform === "win32",
    },
    () => {
      const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
      const result = spawnSync(
        process.execPath,
        [
          "--conditions=development",
          "--import",
          "tsx",
          cli,
          writeFixture(target),
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(result.status, 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.passed, false);
      assert.equal(report.shutdownVerified, false);
      for (const outcome of [
        report.stops.beforeRestart,
        report.stops.afterRestart,
      ]) {
        assert.ok(outcome.cleanedUp);
        assert.equal(outcome.graceful, false);
        assert.equal(outcome.exitCode, target === "worker" ? 0 : null);
        assert.equal(outcome.signal, target === "worker" ? null : "SIGKILL");
        assert.equal(outcome.escalated, true);
        assert.ok(outcome.ms >= 900 && outcome.ms < 8000);
      }
    },
  );
}
