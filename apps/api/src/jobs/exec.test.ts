import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";

import { collectCommand, runLoggedCommand, type CommandLog } from "./exec.js";

function collectingLog(): { log: CommandLog; written: string[] } {
  const written: string[] = [];
  return {
    written,
    log: { write: (chunk) => written.push(String(chunk)) },
  };
}

test("runLoggedCommand streams output to the log and reports the exit code", async () => {
  const { log, written } = collectingLog();
  const result = await runLoggedCommand(
    ["node", "-e", "console.log('out'); console.error('err')"],
    { log },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.ok(written.join("").includes("out"));
  assert.ok(written.join("").includes("err"));
});

test("runLoggedCommand collects stdout when asked", async () => {
  const { log } = collectingLog();
  const result = await runLoggedCommand(
    ["node", "-e", "process.stdout.write('captured'); process.exit(3)"],
    { log, collectStdout: true },
  );

  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, "captured");
});

test("runLoggedCommand rejects an empty command", async () => {
  const { log } = collectingLog();
  await assert.rejects(runLoggedCommand([], { log }), /must not be empty/);
});

test("runLoggedCommand rejects when the executable is missing", async () => {
  const { log } = collectingLog();
  await assert.rejects(
    runLoggedCommand(["definitely-not-a-real-binary-xyz"], { log }),
  );
});

test("runLoggedCommand kills the process on abort", async () => {
  const { log, written } = collectingLog();
  const controller = new AbortController();
  const pending = runLoggedCommand(
    ["node", "-e", "console.log('up'); setInterval(() => {}, 1000)"],
    { log, signal: controller.signal },
  );
  await new Promise((resolveDone) => setTimeout(resolveDone, 300));
  controller.abort();

  const result = await pending;
  assert.equal(result.exitCode, 1);
  assert.ok(written.join("").includes("# terminated by"));
});

test("runLoggedCommand kills immediately when the signal is already aborted", async () => {
  const { log } = collectingLog();
  const controller = new AbortController();
  controller.abort();

  const result = await runLoggedCommand(
    ["node", "-e", "setInterval(() => {}, 1000)"],
    { log, signal: controller.signal },
  );
  assert.equal(result.exitCode, 1);
});

test("collectCommand collects both streams and reports the exit code", async () => {
  const result = await collectCommand("node", [
    "-e",
    "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3",
  ]);

  assert.equal(result.exitCode, 3);
  assert.equal(result.signal, null);
  assert.equal(result.stdout.toString("utf8"), "out");
  assert.equal(result.stderr.toString("utf8"), "err");
  assert.equal(result.truncated, false);
  assert.equal(result.timedOut, false);
});

test("collectCommand kills the process when the combined output cap overflows", async () => {
  const result = await collectCommand(
    "node",
    ["-e", "setInterval(() => process.stdout.write('x'.repeat(1024)), 1)"],
    { maxOutputBytes: 4096 },
  );

  assert.equal(result.truncated, true);
  assert.equal(result.signal, "SIGKILL");
  assert.ok(result.stdout.byteLength <= 4096);
});

test("collectCommand keeps the first bytes and lets the process finish when asked to truncate", async () => {
  const result = await collectCommand(
    "node",
    [
      "-e",
      "process.stdout.write('a'.repeat(100)); process.stderr.write('b'.repeat(100)); process.exitCode = 4",
    ],
    { maxOutputBytes: 150, onOverflow: "truncate" },
  );

  assert.equal(result.exitCode, 4);
  assert.equal(result.signal, null);
  assert.equal(result.truncated, true);
  assert.equal(result.stdout.byteLength + result.stderr.byteLength, 150);
  assert.match(result.stdout.toString("utf8"), /^a*$/);
  assert.match(result.stderr.toString("utf8"), /^b*$/);
});

test("collectCommand kills the process on abort and rejects with the reason", async () => {
  const controller = new AbortController();
  const reason = new Error("stop now");
  const pending = collectCommand(
    "node",
    ["-e", "console.log('up'); setInterval(() => {}, 1000)"],
    { signal: controller.signal },
  );
  await new Promise((resolveDone) => setTimeout(resolveDone, 300));
  controller.abort(reason);

  await assert.rejects(pending, (error) => error === reason);
});

test("collectCommand rejects without spawning when the signal is already aborted", async () => {
  const controller = new AbortController();
  const reason = new Error("already stopped");
  controller.abort(reason);

  await assert.rejects(
    collectCommand("node", ["-e", ""], { signal: controller.signal }),
    (error) => error === reason,
  );
});

test("collectCommand kills the process with the configured signal on timeout", async () => {
  const result = await collectCommand(
    "node",
    ["-e", "setInterval(() => {}, 1000)"],
    { timeoutMs: 200, killSignal: "SIGTERM" },
  );

  assert.equal(result.timedOut, true);
  assert.equal(result.signal, "SIGTERM");
});

test("collectCommand writes stdin and closes it", async () => {
  const result = await collectCommand(
    "node",
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdin: Readable.from(["hello"]) },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.toString("utf8"), "hello");
});

test("collectCommand pipes a readable stdin and reports its failure only after a clean exit", async () => {
  const piped = await collectCommand(
    "node",
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdin: Readable.from([Buffer.from("hel"), Buffer.from("lo")]) },
  );
  assert.equal(piped.exitCode, 0);
  assert.equal(piped.stdout.toString("utf8"), "hello");

  await assert.rejects(
    collectCommand("node", ["-e", "process.stdin.resume()"], {
      stdin: createReadStream("/definitely/missing/input"),
    }),
    /ENOENT/,
  );

  const failed = await collectCommand("node", ["-e", "process.exit(3)"], {
    stdin: createReadStream("/definitely/missing/input"),
  });
  assert.equal(failed.exitCode, 3);
});

test("collectCommand rejects when the executable is missing", async () => {
  await assert.rejects(collectCommand("definitely-not-a-real-binary-xyz", []));
});
