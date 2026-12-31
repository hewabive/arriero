import type { Instance } from "@arriero/core";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serializeLaunchSnapshot } from "./launch-snapshot.js";
import { listProtectedProcessRuns } from "./live-runs.js";
import { processRunReconciler } from "./reconcile.js";
import { linuxProcess, sameLiveProcess } from "../system/linux-process.js";
import { LinuxShutdownTree } from "./linux-shutdown-tree.js";
import { isPidAlive } from "./pid.js";
import {
  createProcessRun,
  latestProcessRun,
  updateProcessRun,
} from "./runs-repository.js";
import { supervisor } from "./supervisor.js";

function makeInstance(name: string, binaryPath: string): Instance {
  return {
    name,
    binaryPath,
    status: "stopped",
    pid: null,
    args: {},
    env: {},
  } as Instance;
}

function seedOpenRun(input: {
  instanceId: string;
  pid: number;
  snapshotBinaryPath: string | null;
}) {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-test-"));
  const logPath = join(dir, "instance.log");
  const rawLogPath = join(dir, "instance.raw.log");
  writeFileSync(logPath, "");
  writeFileSync(rawLogPath, "# raw\n");
  return createProcessRun({
    instanceId: input.instanceId,
    pid: input.pid,
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    logPath,
    rawLogPath,
    launchSnapshot: input.snapshotBinaryPath
      ? serializeLaunchSnapshot({
          binaryPath: input.snapshotBinaryPath,
          cliArgs: ["60"],
          env: {},
          cwd: "/bin",
          numa: null,
          rpcWorkers: [],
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

test("reconcile adopts a live process whose cmdline matches the launch snapshot", async () => {
  const pid = await spawnSleep();
  try {
    seedOpenRun({
      instanceId: "adopt-me",
      pid,
      snapshotBinaryPath: "/bin/sleep",
    });

    const summary = processRunReconciler.reconcile([
      makeInstance("adopt-me", "/bin/sleep"),
    ]);

    assert.equal(summary.adopted, 1);
    const state = supervisor.getState("adopt-me");
    assert.equal(state?.status, "running");
    assert.equal(state?.adopted, true);
    assert.equal(state?.pid, pid);
    assert.equal(latestProcessRun("adopt-me")?.status, "running");
    assert.equal(latestProcessRun("adopt-me")?.adopted, "true");

    supervisor.stop("adopt-me", "operator");
    assert.ok(
      await waitFor(() => latestProcessRun("adopt-me")?.status === "exited"),
      "adopted process should be stopped and finalized",
    );
    assert.equal(supervisor.getState("adopt-me")?.status, "exited");
    assert.equal(latestProcessRun("adopt-me")?.stopReason, "operator");
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("reconcile marks a live process with mismatched cmdline as stale", async () => {
  const pid = await spawnSleep();
  try {
    seedOpenRun({
      instanceId: "mismatch",
      pid,
      snapshotBinaryPath: "/opt/llama/llama-server",
    });

    const summary = processRunReconciler.reconcile([
      makeInstance("mismatch", "/opt/llama/llama-server"),
    ]);

    assert.equal(summary.adopted, 0);
    assert.equal(summary.stale, 1);
    assert.equal(latestProcessRun("mismatch")?.status, "stale");
    assert.equal(supervisor.getState("mismatch"), undefined);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("reconcile leaves a matching run of a quarantined instance open", async () => {
  const pid = await spawnSleep();
  try {
    seedOpenRun({
      instanceId: "quarantined-open",
      pid,
      snapshotBinaryPath: "/bin/sleep",
    });

    const summary = processRunReconciler.reconcile(
      [],
      new Set(["quarantined-open"]),
    );

    assert.equal(summary.deferred, 1);
    assert.equal(latestProcessRun("quarantined-open")?.status, "running");
    assert.equal(supervisor.getState("quarantined-open"), undefined);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("a running instance is adopted once its quarantined file is fixed", async (t) => {
  const quarantined = new Set(["fixed-later", "died-meanwhile"]);
  const [fixed, died] = [await spawnSleep(), await spawnSleep()];
  t.after(() => {
    for (const pid of [fixed, died])
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  });
  for (const [instanceId, pid] of [
    ["fixed-later", fixed],
    ["died-meanwhile", died],
  ] as const)
    seedOpenRun({ instanceId, pid, snapshotBinaryPath: "/bin/sleep" });
  assert.equal(processRunReconciler.reconcile([], quarantined).deferred, 2);

  processRunReconciler.settleDeferred([], quarantined);
  assert.equal(supervisor.getState("fixed-later"), undefined);
  assert.equal(latestProcessRun("died-meanwhile")?.status, "running");

  process.kill(died, "SIGKILL");
  assert.ok(await waitFor(() => !isPidAlive(died)));
  processRunReconciler.settleDeferred([], quarantined);
  assert.equal(latestProcessRun("died-meanwhile")?.status, "exited");
  assert.equal(latestProcessRun("died-meanwhile")?.stopReason, "crash");
  assert.equal(latestProcessRun("fixed-later")?.status, "running");

  processRunReconciler.settleDeferred([
    makeInstance("fixed-later", "/bin/sleep"),
  ]);
  const state = supervisor.getState("fixed-later");
  assert.equal(state?.status, "running");
  assert.equal(state.adopted, true);
  assert.equal(state.pid, fixed);
  supervisor.stop("fixed-later", "operator");
  assert.ok(await supervisor.waitForExit("fixed-later", 5000));
  assert.equal(latestProcessRun("fixed-later")?.stopReason, "operator");
  assert.equal(isPidAlive(fixed), false);
});

test("deferred adoption cannot reopen a closed run even if its PID is live", async (t) => {
  const name = "closed-meanwhile";
  const pid = await spawnSleep();
  t.after(() => {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  });
  const id = seedOpenRun({
    instanceId: name,
    pid,
    snapshotBinaryPath: "/bin/sleep",
  });
  assert.equal(processRunReconciler.reconcile([], new Set([name])).deferred, 1);
  updateProcessRun(id, {
    status: "exited",
    stoppedAt: new Date().toISOString(),
  });
  processRunReconciler.settleDeferred([makeInstance(name, "/bin/sleep")]);
  assert.equal(processRunReconciler.isDeferred(name), false);
  assert.equal(supervisor.getState(name), undefined);
  assert.equal(latestProcessRun(name)?.status, "exited");
  assert.ok(isPidAlive(pid));
});

test("reconcile still marks a quarantined run stale on cmdline mismatch", async () => {
  const pid = await spawnSleep();
  try {
    seedOpenRun({
      instanceId: "quarantined-mismatch",
      pid,
      snapshotBinaryPath: "/opt/llama/llama-server",
    });

    const summary = processRunReconciler.reconcile(
      [],
      new Set(["quarantined-mismatch"]),
    );

    assert.equal(summary.deferred, 0);
    assert.equal(latestProcessRun("quarantined-mismatch")?.status, "stale");
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      void 0;
    }
  }
});

test("reconcile closes runs whose pid is gone", async () => {
  const child = spawn("/bin/sleep", ["0"]);
  const pid = child.pid!;
  await new Promise((resolve) => child.once("exit", resolve));

  seedOpenRun({ instanceId: "dead", pid, snapshotBinaryPath: "/bin/sleep" });

  const summary = processRunReconciler.reconcile([
    makeInstance("dead", "/bin/sleep"),
  ]);

  assert.ok(summary.exited >= 1);
  assert.equal(latestProcessRun("dead")?.status, "exited");
  assert.equal(latestProcessRun("dead")?.stopReason, "crash");
});

test("reconcile adopts a KTransformers bin/sglang root process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-kt-"));
  const binary = join(dir, "sglang");
  writeFileSync(binary, "#!/bin/sh\nwhile :; do sleep 1; done\n", {
    mode: 0o755,
  });
  const child = spawn(binary, ["serve"], {
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  const pid = child.pid!;
  const name = `adopt-kt-${pid}`;
  try {
    seedOpenRun({
      instanceId: name,
      pid,
      snapshotBinaryPath: binary,
    });
    const instance = {
      ...makeInstance(name, binary),
      kind: "ktransformers" as const,
      binaryPathRefId: "kt-bin",
      memory: [],
      rpcWorkers: [],
      engineConfig: {
        type: "ktransformers" as const,
        model: "owner/model",
        cpuWeights: dir,
        method: "FP8" as const,
      },
      scheduling: { evictionPolicy: "idle-only" as const },
    };

    const summary = processRunReconciler.reconcile([instance]);
    assert.equal(summary.adopted, 1);
    assert.equal(supervisor.getState(name)?.adopted, true);

    supervisor.stop(name, "operator");
    assert.ok(
      await waitFor(() => latestProcessRun(name)?.status === "exited"),
      "adopted KTransformers process should stop",
    );
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      void 0;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const linux = { skip: process.platform !== "linux" };

test(
  "an unverifiable shutdown tree stays deferred until verification succeeds",
  linux,
  async (t) => {
    const name = "retry-verification";
    const pid = await spawnSleep();
    t.after(() => {
      if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
    });
    const id = seedOpenRun({
      instanceId: name,
      pid,
      snapshotBinaryPath: "/bin/sleep",
    });
    const instance = makeInstance(name, "/bin/sleep");
    const tree = LinuxShutdownTree.track(pid);
    tree.begin(60_000);
    updateProcessRun(id, { status: "stopping", shutdownTree: "{}" });
    processRunReconciler.reconcile([instance]);
    assert.ok(processRunReconciler.isDeferred(name));
    assert.equal(supervisor.getState(name), undefined);
    assert.ok(listProtectedProcessRuns().some((run) => run.id === id));

    updateProcessRun(id, { shutdownTree: tree.serialize() });
    process.kill(pid, "SIGKILL");
    assert.ok(await waitFor(() => !isPidAlive(pid)));
    processRunReconciler.settleDeferred([instance]);
    assert.equal(processRunReconciler.isDeferred(name), false);
    assert.equal(latestProcessRun(name)?.status, "exited");
  },
);

test(
  "reconcile resumes the original deadline after the group leader exits",
  linux,
  async (t) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const worker = require("node:child_process").spawn(process.execPath, ["-e",
      "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(1), 15000); process.send('ready');"
    ], { stdio: ["ignore","ignore","ignore","ipc"] });
    process.once("SIGTERM", () => process.exit(0));
    worker.once("message", () => process.send(worker.pid));
  `,
      ],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    const pid = child.pid;
    assert.ok(pid);
    const [workerPid] = await once(child, "message");
    const worker = linuxProcess(workerPid);
    assert.ok(worker);
    assert.equal(worker.group, pid);
    t.after(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      if (sameLiveProcess(worker)) process.kill(worker.pid, "SIGKILL");
    });
    const name = "tree-recovery";
    const instance = {
      ...makeInstance(name, process.execPath),
      kind: "openai-server" as const,
    };
    const runId = seedOpenRun({
      instanceId: name,
      pid,
      snapshotBinaryPath: process.execPath,
    });
    const tree = LinuxShutdownTree.track(pid);
    tree.begin(1500);
    updateProcessRun(runId, {
      status: "stopping",
      stopReason: "delete",
      shutdownTree: tree.serialize(),
    });
    const exited = once(child, "exit");
    assert.ok(tree.signal("SIGTERM"));
    await exited;
    assert.ok(sameLiveProcess(worker));
    processRunReconciler.reconcile([instance]);
    const state = supervisor.getState(name);
    assert.equal(state?.status, "stopping");
    assert.equal(state?.adopted, true);
    assert.ok(await supervisor.waitForExit(name, 4000));
    assert.ok(Date.now() >= tree.deadline - 10);
    assert.equal(supervisor.getState(name)?.escalated, true);
    assert.equal(sameLiveProcess(worker), false);
    assert.equal(latestProcessRun(name)?.shutdownTree, null);
    assert.equal(latestProcessRun(name)?.stopReason, "delete");
  },
);

test(
  "a stop deferred without its instance settles without another manager restart",
  linux,
  async (t) => {
    const defer = async (name: string, graceMs: number) => {
      const pid = await spawnSleep();
      const original = linuxProcess(pid);
      assert.ok(original);
      t.after(() => {
        if (sameLiveProcess(original)) process.kill(pid, "SIGKILL");
      });
      const runId = seedOpenRun({
        instanceId: name,
        pid,
        snapshotBinaryPath: "/bin/sleep",
      });
      const tree = LinuxShutdownTree.track(pid);
      tree.begin(graceMs);
      updateProcessRun(runId, {
        status: "stopping",
        stopReason: "operator",
        shutdownTree: tree.serialize(),
      });
      return original;
    };
    const isProtected = (name: string) =>
      listProtectedProcessRuns().some((run) => run.instanceId === name);
    const gone = await defer("deferred-gone", 60_000);
    const back = await defer("deferred-back", 1);
    assert.ok(processRunReconciler.reconcile([]).deferred >= 2);

    processRunReconciler.settleDeferred([]);
    assert.ok(isProtected("deferred-gone") && isProtected("deferred-back"));
    assert.equal(latestProcessRun("deferred-gone")?.status, "stopping");
    assert.ok(sameLiveProcess(back));

    process.kill(gone.pid, "SIGKILL");
    assert.ok(await waitFor(() => !sameLiveProcess(gone)));
    processRunReconciler.settleDeferred([
      { ...makeInstance("deferred-back", "/bin/sleep"), kind: "openai-server" },
    ]);
    const closed = latestProcessRun("deferred-gone");
    assert.equal(closed?.status, "exited");
    assert.equal(closed.stopReason, "operator");
    assert.equal(closed.shutdownTree, null);
    assert.equal(isProtected("deferred-gone"), false);

    assert.equal(supervisor.getState("deferred-back")?.status, "stopping");
    assert.ok(await supervisor.waitForExit("deferred-back", 4000));
    assert.equal(supervisor.getState("deferred-back")?.escalated, true);
    assert.equal(sameLiveProcess(back), false);
    assert.equal(isProtected("deferred-back"), false);
  },
);

test(
  "a reused PID or a previous boot cannot authorize signalling another process",
  linux,
  async (t) => {
    const pid = await spawnSleep();
    const original = linuxProcess(pid);
    assert.ok(original);
    t.after(() => {
      if (sameLiveProcess(original)) process.kill(pid, "SIGKILL");
    });
    const tree = LinuxShutdownTree.track(pid);
    tree.begin(1000);
    const saved = JSON.parse(tree.serialize());
    assert.equal(
      LinuxShutdownTree.restore(
        JSON.stringify({ ...saved, boot: "old-boot" }),
        pid,
      ),
      null,
    );
    saved.root.start = "0";
    const restored = LinuxShutdownTree.restore(JSON.stringify(saved), pid);
    assert.ok(restored);
    assert.equal(restored.remaining(), false);
    assert.equal(restored.signal("SIGKILL"), false);
    assert.ok(sameLiveProcess(original));
  },
);

test("a zombie group leader does not hold a shutdown open", linux, async () => {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-zombie-"));
  const release = join(dir, "release");
  const parent = spawn(
    process.execPath,
    [
      "-e",
      `
    const { existsSync } = require("node:fs");
    const child = require("node:child_process").spawn(process.execPath, ["-e", ""], {detached:true, stdio:"ignore"});
    process.send(child.pid);
    const buffer = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    while (!existsSync(process.argv[1]) && Date.now() < deadline) Atomics.wait(buffer,0,0,20);
  `,
      release,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  const exit = once(parent, "exit");
  try {
    const [pid] = await once(parent, "message");
    const tree = LinuxShutdownTree.track(pid);
    assert.ok(await waitFor(() => linuxProcess(pid)?.state === "Z"));
    assert.equal(tree.remaining(), false);
    assert.equal(tree.signal("SIGKILL"), false);
  } finally {
    writeFileSync(release, "");
    await exit;
    rmSync(dir, { recursive: true, force: true });
  }
});
