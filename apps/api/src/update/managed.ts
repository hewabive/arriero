import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import Database from "better-sqlite3";
import { inspectFiles, inspectInput, sourceName } from "./input.js";
import { inputPolicy } from "./input-policy.js";
import type { ServiceDrain } from "./drain.js";
import { findExecutableInPath } from "../system/tool-probe.js";
import { readBuild, readJson } from "./release.js";
import { prepareStartup } from "./startup.js";

import { isMainThread } from "node:worker_threads";
import { releaseHost } from "./release-host.js";
const { app } = releaseHost;
const flag = "--" + app + "-launch=";
const argument = process.argv[2]?.startsWith(flag)
  ? process.argv[2]
  : undefined;
const cli = releaseHost.cli && process.argv[1]?.endsWith("/dist/cli.js");
if (argument && cli) process.argv.splice(2, 1);
const launchFields = {
  attempt: z.string().uuid(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  dataDir: z.string(),
  configDir: z.string(),
  runtimeDir: z.string().optional(),
  pluginsDir: z.string().optional(),
  installationDir: z.string(),
};
const handshake = argument
  ? z
      .discriminatedUnion("protocol", [
        z.object({ ...launchFields, protocol: z.literal(1) }).strict(),
        z
          .object({
            ...launchFields,
            protocol: z.literal(2),
            operation: z.string().uuid(),
            step: z.number().int().min(0).max(31),
            from: z.string().regex(/^[a-f0-9]{40}$/),
            storage: z.string(),
            epoch: z.number().int().positive(),
            reader: z.number().int().positive(),
          })
          .strict(),
      ])
      .parse(JSON.parse(argument.slice(flag.length)))
  : null;

export const managedLaunch = handshake !== null;
export const maintenanceLaunch = handshake?.protocol === 2;

export function managerStartup(
  root: string,
  dataDir: string,
  configDir: string,
) {
  const worker =
    releaseHost.auxiliaryWorker ||
    (!isMainThread && !!process.env[releaseHost.installationVariable]);
  if (!handshake && !worker)
    return prepareStartup(root, app, dataDir, configDir);
  const { commit, release } = readBuild(root, app);
  const transition =
    release.leave !== release.enter || release.writes === "state";
  if (!transition) {
    if (maintenanceLaunch) throw new Error("Unexpected migration request");
    return prepareStartup(root, app, dataDir, configDir);
  }
  const input = handshake?.protocol === 2 ? handshake : null;
  if (
    !commit ||
    (!worker &&
      (commit !== handshake?.commit ||
        !process.connected ||
        !process.send ||
        process.argv[1] !==
          join(
            root,
            "apps/api/dist",
            input ? "update/maintenance.js" : cli ? "cli.js" : "index.js",
          ))) ||
    (input &&
      (input.from === commit ||
        input.epoch !== release.enter ||
        input.reader < release.needs ||
        input.reader > release.ships))
  )
    throw new Error("Unapproved release transition");
  const valid = () => {
    const storage = [dataDir, configDir, join(dataDir, app + ".db")]
      .map((path) => {
        if (realpathSync(path) !== path)
          throw new Error("Redirected storage during transition");
        const { dev, ino } = statSync(path, { bigint: true });
        return String(dev) + "/" + String(ino);
      })
      .join(":");
    return (
      (!input || input.storage === storage) &&
      isDeepStrictEqual(readJson(join(dataDir, ".update-state.json")), {
        schema: 1,
        app: app,
        line: "stable",
        epoch: input?.epoch ?? release.leave,
        reader: input?.reader ?? release.ships,
        commit: input?.from ?? commit,
        storage,
      })
    );
  };
  if (!valid()) throw new Error("Incompatible transition receipt");
  let confirmed = false;
  return {
    bootId: randomUUID(),
    release,
    commit,
    confirm() {
      if (!valid()) throw new Error("Storage changed during transition");
      confirmed = true;
    },
    current: () => confirmed && valid(),
  };
}

export function reportMigration(bootId: string, epoch: number, reader: number) {
  if (handshake?.protocol !== 2 || !process.send)
    throw new Error("Expected a migration request");
  const { protocol, attempt, operation, step, commit } = handshake;
  process.send(
    {
      type: "migrated",
      protocol,
      attempt,
      operation,
      step,
      commit,
      bootId,
      epoch,
      reader,
    },
    (error: Error | null) => process.exit(error ? 1 : 0),
  );
}

const unmarked = !managedLaunch && isMainThread && !releaseHost.auxiliaryWorker;
const marked = (root: string) =>
  !!lstatSync(join(root, "." + app + "-launcher.json"), {
    throwIfNoEntry: false,
  });
let lockedData: string | undefined;

export function guardDataDirectory(dataDir: string) {
  if (!unmarked || lockedData === dataDir) return;
  if (marked(dataDir))
    throw new Error("Use the release launcher for managed data");
  if (process.platform !== "linux") return;
  const flock = findExecutableInPath("flock", process.env.PATH);
  if (!flock) return;
  const fd = openSync(dataDir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    execFileSync(flock, ["--shared", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
    });
    if (marked(dataDir)) throw new Error("Data was adopted during startup");
    lockedData = dataDir;
  } catch (cause) {
    closeSync(fd);
    throw new Error("Cannot share the data directory with a release launcher", {
      cause,
    });
  }
}

export function checkSourceStorage(dataDir: string, configDir: string) {
  if (inputPolicy.app !== app) throw new Error("Wrong database policy");
  inspectFiles(inputPolicy, configDir);
  const exists = (name: string) =>
    !!lstatSync(join(dataDir, name), { throwIfNoEntry: false });
  const fresh = !managedLaunch && !exists(".update-state.json");
  const name = sourceName(inputPolicy, exists);
  if (fresh && !name) return;
  if (!name || (!fresh && name !== app + ".db"))
    throw new Error("Expected the installed database");
  const input = new Database(join(dataDir, name), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    if (
      fresh &&
      input.pragma("user_version", { simple: true }) === 0 &&
      !input
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1",
        )
        .get()
    )
      return;
    inspectInput(input, inputPolicy);
  } finally {
    input.close();
  }
}

export function checkLaunch(locations: {
  dataDir: string;
  configDir: string;
  runtimeDir?: string;
  pluginsDir?: string;
  installationDir: string;
  commit: string | null;
}) {
  if (!handshake) {
    if (unmarked && marked(locations.installationDir))
      throw new Error("Start this installation through its release launcher");
    if (unmarked && lstatSync(locations.dataDir, { throwIfNoEntry: false }))
      guardDataDirectory(locations.dataDir);
    return;
  }
  if (
    !process.send ||
    !process.connected ||
    handshake.commit !== locations.commit ||
    handshake.dataDir !== locations.dataDir ||
    handshake.configDir !== locations.configDir ||
    handshake.runtimeDir !== locations.runtimeDir ||
    handshake.pluginsDir !== locations.pluginsDir ||
    handshake.installationDir !== locations.installationDir
  )
    throw new Error("Launcher and release disagree on the installation");
  process.once("disconnect", () => {
    process.kill(process.pid, "SIGTERM");
  });
  if (cli) process.channel?.unref();
}

export function reportReady(
  bootId: string,
  admit: () => void,
  drain: ServiceDrain,
) {
  if (!handshake) return admit();
  if (maintenanceLaunch) throw new Error("Maintenance cannot admit traffic");
  process.once("message", (message) => {
    const result = z
      .object({
        type: z.literal("committed"),
        attempt: z.literal(handshake.attempt),
        bootId: z.literal(bootId),
      })
      .strict()
      .safeParse(message);
    if (!result.success) throw new Error("Invalid launcher acknowledgment");
    process.on("message", (request) => {
      drain.control(request, (reply) => {
        if (process.connected) process.send!(reply);
      });
    });
    admit();
  });
  process.send!({
    type: "ready",
    protocol: 1,
    drain: 1,
    attempt: handshake.attempt,
    commit: handshake.commit,
    bootId,
  });
}
