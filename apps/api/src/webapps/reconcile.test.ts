import { Hono } from "hono";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

import { isPidAlive } from "../process/pid.js";
import { registerWebappRoutes } from "../routes/webapps.routes.js";
import {
  getWebappRecord,
  listWebappRecords,
  resetWebappsCache,
} from "./config-files.js";
import { serializeWebappLaunchSnapshot } from "./launch.js";
import { webappDataDir } from "./paths.js";
import { webappRunReconciler } from "./reconcile.js";
import { createWebapp } from "./repository.js";
import {
  createWebappRun,
  deleteWebappRuns,
  latestWebappRun,
} from "./runs-repository.js";
import { webappSupervisor } from "./supervisor.js";

beforeEach(() => {
  resetWebappsCache();
});

function makeRecord(name: string) {
  createWebapp(
    {
      name,
      kind: "open-webui",
      envSpecId: "env-spec-1",
      autostart: false,
      createProxySource: false,
    },
    null,
  );
}

function seedOpenRun(input: {
  name: string;
  pid: number;
  snapshotBinaryPath: string | null;
}) {
  const dir = mkdtempSync(join(tmpdir(), "webapp-reconcile-test-"));
  const logPath = join(dir, "webapp.log");
  const rawLogPath = join(dir, "webapp.raw.log");
  writeFileSync(logPath, "");
  writeFileSync(rawLogPath, "# raw\n");
  return createWebappRun({
    webappId: input.name,
    pid: input.pid,
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    logPath,
    rawLogPath,
    launchSnapshot: input.snapshotBinaryPath
      ? serializeWebappLaunchSnapshot({
          binaryPath: input.snapshotBinaryPath,
          cliArgs: ["60"],
          cwd: "/tmp",
          envSpecId: "env-spec-1",
          renderHash: "test-hash",
        })
      : null,
  });
}

async function spawnSleep() {
  const child = spawn("/bin/sleep", ["60"], {
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  return child.pid!;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

test("reconcile adopts a live webapp whose cmdline matches the launch snapshot", async () => {
  const pid = await spawnSleep();
  try {
    makeRecord("adopt-webapp");
    seedOpenRun({
      name: "adopt-webapp",
      pid,
      snapshotBinaryPath: "/bin/sleep",
    });

    const summary = webappRunReconciler.reconcile(listWebappRecords());

    assert.equal(summary.adopted, 1);
    const state = webappSupervisor.getState("adopt-webapp");
    assert.equal(state?.status, "running");
    assert.equal(state?.adopted, true);
    assert.equal(state?.pid, pid);
    assert.equal(latestWebappRun("adopt-webapp")?.status, "running");
    assert.equal(latestWebappRun("adopt-webapp")?.adopted, "true");

    webappSupervisor.stop("adopt-webapp", "operator");
    assert.ok(
      await waitFor(() => latestWebappRun("adopt-webapp")?.status === "exited"),
      "adopted webapp should be stopped and finalized",
    );
    assert.equal(webappSupervisor.getState("adopt-webapp")?.status, "exited");
    assert.equal(latestWebappRun("adopt-webapp")?.stopReason, "operator");
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("reconcile marks a live webapp run with mismatched cmdline as stale", async () => {
  const pid = await spawnSleep();
  try {
    makeRecord("mismatch-webapp");
    seedOpenRun({
      name: "mismatch-webapp",
      pid,
      snapshotBinaryPath: "/opt/envs/open-webui/bin/open-webui",
    });

    const summary = webappRunReconciler.reconcile(listWebappRecords());

    assert.equal(summary.adopted, 0);
    assert.equal(summary.stale, 1);
    assert.equal(latestWebappRun("mismatch-webapp")?.status, "stale");
    assert.equal(webappSupervisor.getState("mismatch-webapp"), undefined);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("reconcile leaves a matching run of a quarantined webapp open", async () => {
  const pid = await spawnSleep();
  try {
    seedOpenRun({
      name: "quarantined-webapp",
      pid,
      snapshotBinaryPath: "/bin/sleep",
    });

    const summary = webappRunReconciler.reconcile(
      [],
      new Set(["quarantined-webapp"]),
    );

    assert.equal(summary.deferred, 1);
    assert.equal(latestWebappRun("quarantined-webapp")?.status, "running");
    assert.equal(webappSupervisor.getState("quarantined-webapp"), undefined);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("a running webapp is adopted once its quarantined file is fixed", async (t) => {
  const name = "fixed-webapp";
  const pid = await spawnSleep();
  t.after(() => {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  });
  seedOpenRun({ name, pid, snapshotBinaryPath: "/bin/sleep" });
  const quarantined = new Set([name]);
  assert.equal(webappRunReconciler.reconcile([], quarantined).deferred, 1);
  webappRunReconciler.settleDeferred([], quarantined);
  assert.equal(webappSupervisor.getState(name), undefined);

  makeRecord(name);
  webappRunReconciler.settleDeferred(listWebappRecords());
  const state = webappSupervisor.getState(name);
  assert.equal(state?.status, "running");
  assert.equal(state.pid, pid);
  webappSupervisor.stop(name, "operator");
  assert.ok(await webappSupervisor.waitForStopped(name, 5000));
  assert.equal(latestWebappRun(name)?.stopReason, "operator");
  assert.equal(isPidAlive(pid), false);
});

test("a restored webapp keeps its run, logs and data until adoption and exit", async (t) => {
  const app = new Hono();
  registerWebappRoutes(app);
  const name = "restoring-webapp";
  const url = "/api/webapps/" + name;
  const pid = await spawnSleep();
  t.after(() => {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  });
  const run = seedOpenRun({ name, pid, snapshotBinaryPath: "/bin/sleep" });
  const rawLog = latestWebappRun(name)?.rawLogPath;
  assert.ok(rawLog);
  mkdirSync(webappDataDir(name), { recursive: true });
  const data = join(webappDataDir(name), "data");
  writeFileSync(data, "preserve");
  assert.equal(webappRunReconciler.reconcile([], new Set([name])).deferred, 1);
  makeRecord(name);
  for (const action of ["start", "restart"]) {
    const response = await app.request(url + "/" + action, { method: "POST" });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /reconciliation/);
  }
  const remove = () => app.request(url, { method: "DELETE" });
  assert.equal((await remove()).status, 409);
  assert.ok(getWebappRecord(name));
  assert.equal(latestWebappRun(name)?.id, run);
  assert.ok(isPidAlive(pid) && existsSync(rawLog) && existsSync(data));

  webappRunReconciler.settleDeferred(listWebappRecords());
  assert.equal(webappSupervisor.getState(name)?.pid, pid);
  const timeout = t.mock.method(
    webappSupervisor,
    "waitForStopped",
    async () => false,
  );
  const conflict = await remove();
  timeout.mock.restore();
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /Timed out stopping/);
  assert.ok(getWebappRecord(name));
  assert.equal(latestWebappRun(name)?.id, run);
  assert.ok(existsSync(rawLog) && existsSync(data));
  assert.equal((await remove()).status, 200);
  assert.equal(isPidAlive(pid), false);
  assert.equal(latestWebappRun(name), null);
  assert.ok(!existsSync(rawLog) && !existsSync(data));
});

test("a replacement webapp cannot adopt a deleted run with the same name", async (t) => {
  const name = "recreated-webapp";
  const pid = await spawnSleep();
  t.after(() => {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  });
  seedOpenRun({ name, pid, snapshotBinaryPath: "/bin/sleep" });
  assert.equal(webappRunReconciler.reconcile([], new Set([name])).deferred, 1);
  deleteWebappRuns(name);
  makeRecord(name);
  webappRunReconciler.settleDeferred(listWebappRecords());
  assert.equal(webappRunReconciler.isDeferred(name), false);
  assert.equal(webappSupervisor.getState(name), undefined);
  assert.equal(latestWebappRun(name), null);
  assert.ok(isPidAlive(pid));
});

test("reconcile closes webapp runs whose pid is gone", async () => {
  const child = spawn("/bin/sleep", ["0"]);
  const pid = child.pid!;
  await new Promise((resolve) => child.once("exit", resolve));

  seedOpenRun({ name: "dead-webapp", pid, snapshotBinaryPath: "/bin/sleep" });

  const summary = webappRunReconciler.reconcile(listWebappRecords());

  assert.ok(summary.exited >= 1);
  assert.equal(latestWebappRun("dead-webapp")?.status, "exited");
  assert.equal(latestWebappRun("dead-webapp")?.stopReason, "crash");
});
