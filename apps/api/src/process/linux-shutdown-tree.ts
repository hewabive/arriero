import { readdirSync } from "node:fs";
import { z } from "zod";

import { logger } from "../logger.js";
import { traceBlockingSection } from "../system/event-loop.js";
import {
  isLiveProcess,
  linuxProcess,
  processGroupExists,
  readBootId,
  sameLiveProcess,
  type LinuxProcess,
} from "../system/linux-process.js";

const identity = z.object({
  pid: z.number().int().min(2),
  start: z.string().regex(/^\d+$/).nullable(),
});

const shutdown = z.object({
  boot: z.string().min(1).nullable(),
  root: identity,
  members: z.array(identity),
  deadline: z.number().int().positive(),
});

function bootId() {
  const id = readBootId();
  if (!id) logger.warn("Cannot identify the current boot for process recovery");
  return id;
}

function processTable() {
  return traceBlockingSection("process:shutdown-tree", () => {
    const table: LinuxProcess[] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const info = linuxProcess(Number(entry));
      if (info) table.push(info);
    }
    return table;
  });
}

export class LinuxShutdownTree {
  private inspectionFailed = false;
  private nextScanAt = 0;
  private constructor(private readonly data: z.infer<typeof shutdown>) {}

  static track(pid: number) {
    if (!Number.isSafeInteger(pid) || pid < 2)
      throw new Error("Invalid managed PID");
    const tree = new LinuxShutdownTree({
      boot: bootId(),
      root: { pid, start: null },
      deadline: 0,
      members: [],
    });
    tree.data.root.start = tree.inspect(
      () => linuxProcess(pid)?.start ?? null,
      null,
    );
    return tree;
  }

  private inspect<T>(check: () => T, unknown: T): T {
    try {
      return check();
    } catch (error) {
      if (!this.inspectionFailed) {
        logger.warn(
          { err: error, pid: this.data.root.pid },
          "Cannot verify managed process tree",
        );
        this.inspectionFailed = true;
      }
      return unknown;
    }
  }

  begin(graceMs: number) {
    this.inspect(() => this.discover(true), true);
    this.data.deadline = Date.now() + graceMs;
  }

  static restore(raw: string, pid: number) {
    const data = shutdown.parse(JSON.parse(raw));
    if (data.root.pid !== pid) throw new Error("Shutdown tree PID mismatch");
    const boot = bootId();
    if (!boot || !data.boot)
      throw new Error("Cannot verify shutdown tree boot");
    return data.boot === boot ? new LinuxShutdownTree(data) : null;
  }

  serialize() {
    return JSON.stringify(this.data);
  }

  get deadline() {
    return this.data.deadline;
  }

  rootAlive() {
    return this.inspect(
      () =>
        this.data.root.start === null
          ? linuxProcess(this.data.root.pid) !== null
          : sameLiveProcess(this.data.root),
      true,
    );
  }

  private inGroup(info: LinuxProcess) {
    return (
      info.group === this.data.root.pid && info.session === this.data.root.pid
    );
  }

  private discover(initial: boolean) {
    const { root, members } = this.data;
    const table = processTable();
    const known = new Map([root, ...members].map((p) => [p.pid, p.start]));
    const owned = new Set(
      table.filter((p) => known.get(p.pid) === p.start).map((p) => p.pid),
    );
    const leader = table.find((p) => p.pid === root.pid);
    const reused = leader && root.start !== null && leader.start !== root.start;
    const group = table.filter((p) => this.inGroup(p));
    if (
      root.start !== null &&
      !reused &&
      (initial || group.some((p) => owned.has(p.pid)))
    ) {
      for (const p of group) owned.add(p.pid);
    }
    for (let size = -1; size !== owned.size; ) {
      size = owned.size;
      for (const p of table) {
        if (owned.has(p.parent)) owned.add(p.pid);
      }
    }
    this.data.members = table
      .filter((p) => owned.has(p.pid) && p.pid !== root.pid)
      .map(({ pid, start }) => ({ pid, start }));
    if (table.some((p) => owned.has(p.pid) && isLiveProcess(p))) return true;
    if (reused || (group.length && group.every((p) => !isLiveProcess(p))))
      return false;
    return processGroupExists(root.pid);
  }

  remaining() {
    if (this.rootAlive()) return true;
    return this.inspect(() => {
      if (this.data.members.some(sameLiveProcess)) return true;
      if (!processGroupExists(this.data.root.pid)) return false;
      if (performance.now() < this.nextScanAt) return true;
      this.nextScanAt = performance.now() + 1000;
      return this.discover(false);
    }, true);
  }

  signal(signal: NodeJS.Signals) {
    return this.inspect(() => this.signalMembers(signal), false);
  }

  private signalMembers(signal: NodeJS.Signals) {
    let groupSignalled = false;
    let sent = false;
    for (const member of [this.data.root, ...this.data.members]) {
      if (member.pid < 2) continue;
      const current = linuxProcess(member.pid);
      if (current?.start !== member.start || !isLiveProcess(current)) continue;
      const group = this.inGroup(current);
      if (group && groupSignalled) continue;
      const target = group ? -this.data.root.pid : member.pid;
      try {
        process.kill(target, signal);
        if (group) groupSignalled = true;
        sent = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          logger.warn(
            { err: error, target, signal },
            "Could not signal managed process",
          );
        }
      }
    }
    return sent;
  }
}
