import { readFileSync } from "node:fs";

import { readSysString } from "./sysfs.js";

export type LinuxProcess = {
  pid: number;
  start: string;
  state: string;
  parent: number;
  group: number;
  session: number;
};

export function parseProcessStat(pid: number, stat: string): LinuxProcess {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  const start = fields[19];
  if (!state || !start) throw new Error(`Invalid process stat for ${pid}`);
  return {
    pid,
    start,
    state,
    parent: Number(fields[1]),
    group: Number(fields[2]),
    session: Number(fields[3]),
  };
}

export function isProcessGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

export function linuxProcess(pid: number): LinuxProcess | null {
  try {
    return parseProcessStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    if (isProcessGone(error)) return null;
    throw error;
  }
}

export function isLiveProcess(info: LinuxProcess): boolean {
  return info.state !== "Z" && info.state !== "X";
}

export function sameLiveProcess(member: {
  pid: number;
  start: string | null;
}): boolean {
  const current = linuxProcess(member.pid);
  return (
    current !== null && current.start === member.start && isLiveProcess(current)
  );
}

export function processGroupExists(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

export function readBootId(): string | null {
  return readSysString("/proc/sys/kernel/random/boot_id");
}
