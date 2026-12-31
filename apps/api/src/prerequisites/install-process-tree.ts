import type { PrerequisiteInstallCapability } from "@arriero/core";
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import {
  isLiveProcess,
  isProcessGone,
  parseProcessStat,
  processGroupExists,
  type LinuxProcess,
} from "../system/linux-process.js";

const execFileAsync = promisify(execFile);

async function readProcess(pid: number): Promise<LinuxProcess | null> {
  try {
    return parseProcessStat(pid, await readFile(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    if (isProcessGone(error)) return null;
    throw error;
  }
}

export class InstallProcessTree {
  private known: LinuxProcess[] | null = null;

  constructor(
    private readonly pid: number,
    private readonly method: PrerequisiteInstallCapability["method"],
  ) {}

  private async remaining(): Promise<LinuxProcess[]> {
    const entries = await readdir("/proc");
    const table = (
      await Promise.all(
        entries
          .filter((entry) => /^\d+$/.test(entry))
          .map((entry) => readProcess(Number(entry))),
      )
    ).filter((entry): entry is LinuxProcess => entry !== null);
    const knownStarts =
      this.known === null
        ? null
        : new Map(this.known.map((known) => [known.pid, known.start]));
    const selected = new Set(
      table
        .filter((entry) =>
          knownStarts === null
            ? entry.pid === this.pid || entry.group === this.pid
            : knownStarts.get(entry.pid) === entry.start,
        )
        .map((entry) => entry.pid),
    );
    const groups = new Set<number>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const entry of table) {
        if (
          selected.has(entry.pid) ||
          selected.has(entry.parent) ||
          groups.has(entry.group)
        ) {
          if (!selected.has(entry.pid) || !groups.has(entry.group))
            changed = true;
          selected.add(entry.pid);
          groups.add(entry.group);
        }
      }
    }
    this.known = table.filter((entry) => selected.has(entry.pid));
    return this.known.filter(isLiveProcess);
  }

  private async anyAlive(processes: LinuxProcess[]): Promise<boolean> {
    const current = await Promise.all(
      processes.map((entry) => readProcess(entry.pid)),
    );
    if (
      current.some(
        (entry, index) =>
          entry !== null &&
          entry.start === processes[index]?.start &&
          isLiveProcess(entry),
      )
    )
      return true;
    return [...new Set(processes.map((entry) => entry.group))].some(
      processGroupExists,
    );
  }

  private async waitForExit(
    processes: LinuxProcess[],
    ms: number,
  ): Promise<LinuxProcess[]> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && (await this.anyAlive(processes))) {
      await setTimeout(50);
    }
    return this.remaining();
  }

  private async signal(
    processes: LinuxProcess[],
    signal: NodeJS.Signals,
  ): Promise<void> {
    const groups = [
      ...new Set(processes.map((entry) => entry.group)),
    ].reverse();
    for (const group of groups) {
      try {
        if (this.method === "passwordless-sudo") {
          await execFileAsync(
            "sudo",
            ["-n", "kill", "-s", signal, "--", String(-group)],
            { timeout: 5000 },
          );
        } else {
          process.kill(-group, signal);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
        if (!(await this.remaining()).some((entry) => entry.group === group))
          continue;
        throw error;
      }
    }
  }

  async terminate(): Promise<void> {
    const running = await this.remaining();
    await this.signal(running, "SIGTERM");
    const surviving = await this.waitForExit(running, 3000);
    if (surviving.length === 0) return;
    await this.signal(surviving, "SIGKILL");
    const remaining = await this.waitForExit(surviving, 1000);
    if (remaining.length > 0)
      throw new Error(
        `Installation processes are still alive: ${remaining.map((entry) => entry.pid).join(", ")}`,
      );
  }
}
