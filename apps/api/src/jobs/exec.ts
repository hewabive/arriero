import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type CommandLog = { write(chunk: string | Buffer): unknown };

export type CommandResult = { exitCode: number; stdout: string };

export type RunCommandOptions = {
  log: CommandLog;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  collectStdout?: boolean;
};

export type CollectCommandOptions = {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  stdin?: Readable | undefined;
  maxOutputBytes?: number | undefined;
  onOverflow?: "kill" | "truncate" | undefined;
  killSignal?: NodeJS.Signals | undefined;
  countStderr?: boolean | undefined;
};

export type CollectedCommand = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
  timedOut: boolean;
};

export function killProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGTERM",
): void {
  if (!pid) {
    return;
  }
  try {
    if (process.platform === "win32") {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
  } catch {}
}

export function runLoggedCommand(
  command: readonly string[],
  options: RunCommandOptions,
): Promise<CommandResult> {
  const executable = command[0];
  if (!executable) {
    return Promise.reject(new Error("command must not be empty"));
  }
  return new Promise((resolveDone, reject) => {
    const child = spawn(executable, command.slice(1), {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let settled = false;
    const chunks: Buffer[] = [];
    const onAbort = () => killProcessTree(child.pid);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (options.collectStdout) {
        chunks.push(chunk);
      }
      options.log.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => options.log.write(chunk));

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });

    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (signal) {
        options.log.write(`\n# terminated by ${signal}\n`);
      }
      resolveDone({
        exitCode: code ?? 1,
        stdout: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

export async function collectCommand(
  command: string,
  args: readonly string[],
  options: CollectCommandOptions = {},
): Promise<CollectedCommand> {
  options.signal?.throwIfAborted();
  const maxOutputBytes = options.maxOutputBytes ?? Number.POSITIVE_INFINITY;
  const killSignal = options.killSignal ?? "SIGKILL";
  return await new Promise((resolveDone, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let input = Promise.resolve();
    if (options.stdin !== undefined) {
      child.stdin?.on("error", () => undefined);
      input = pipeline(options.stdin, child.stdin!);
      input.catch(() => undefined);
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let truncated = false;
    let settled = false;
    let exited = false;
    child.on("exit", () => {
      exited = true;
    });
    const collected = (timedOut: boolean, signal: NodeJS.Signals | null) => ({
      exitCode: null,
      signal,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
      truncated,
      timedOut,
    });
    const onAbort = (): void => {
      if (exited) return;
      killProcessTree(child.pid, killSignal);
      if (settle()) reject(options.signal?.reason);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      options.timeoutMs === undefined
        ? null
        : setTimeout(() => {
            if (exited) return;
            killProcessTree(child.pid, killSignal);
            if (settle()) resolveDone(collected(true, killSignal));
          }, options.timeoutMs);
    const collect = (target: Buffer[], value: Buffer): void => {
      if (truncated) return;
      if (target === stderr && options.countStderr === false) {
        target.push(value);
        return;
      }
      const remaining = maxOutputBytes - outputBytes;
      if (value.byteLength <= remaining) {
        outputBytes += value.byteLength;
        target.push(value);
        return;
      }
      truncated = true;
      if (options.onOverflow === "truncate") {
        target.push(value.subarray(0, remaining));
        outputBytes = maxOutputBytes;
        return;
      }
      killProcessTree(child.pid, killSignal);
    };
    child.stdout?.on("data", (value: Buffer) => collect(stdout, value));
    child.stderr?.on("data", (value: Buffer) => collect(stderr, value));
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      return true;
    };
    child.on("error", (error) => {
      if (settle()) reject(error);
    });
    child.on("close", (code, signal) => {
      if (!settle()) return;
      const result = { ...collected(false, signal), exitCode: code };
      input.then(
        () => resolveDone(result),
        (error) => (code === 0 ? reject(error) : resolveDone(result)),
      );
    });
  });
}
