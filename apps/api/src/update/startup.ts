import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

import {
  fullCommit,
  localRelease,
  readBuild,
  readJson,
  type Release,
} from "./release.js";

type Receipt = {
  schema: 1;
  app: string;
  line: string;
  epoch: number;
  reader: number;
  commit: string;
  storage: string;
};

function identity(dataDir: string, configDir: string, app: string) {
  return [dataDir, configDir, resolve(dataDir, app + ".db")]
    .map((path) => {
      const { dev, ino } = statSync(path, { bigint: true });
      return String(dev) + "/" + String(ino);
    })
    .join(":");
}

function storeReceipt(directory: string, path: string, receipt: Receipt) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(receipt) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(temporary, path);
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function startupCheck(
  dataDir: string,
  configDir: string,
  release: Release,
  commit: string | null,
) {
  const path = resolve(dataDir, ".update-state.json");
  const bootId = randomUUID();
  const { app, line, enter, leave, ships } = release;
  const prior = lstatSync(path, { throwIfNoEntry: false })
    ? (readJson(path) as Partial<Receipt> | null)
    : undefined;
  if (
    prior !== undefined &&
    (!prior ||
      Object.keys(prior).length !== 7 ||
      prior.schema !== 1 ||
      prior.app !== app ||
      prior.line !== line ||
      !fullCommit(prior.commit) ||
      prior.epoch !== enter ||
      !Number.isSafeInteger(prior.reader) ||
      !prior.reader ||
      prior.reader < release.needs ||
      prior.reader > ships ||
      !prior.storage ||
      typeof prior.storage !== "string")
  ) {
    throw new Error(
      "Incompatible update state. Check the data directory and the manual upgrade procedure.",
    );
  }
  if (enter !== leave || release.writes === "state")
    throw new Error(
      "An explicit backed-up migration is required before starting this release",
    );
  const adoption = enter === 1 && release.needs === 1;
  if (!adoption && (!prior || !commit))
    throw new Error("Manual adoption required before opening this storage");
  if (prior) {
    const storage = identity(dataDir, configDir, app);
    if (prior.storage !== storage && (!adoption || prior.commit !== commit))
      throw new Error(
        "Storage changed since the previous boot. Verify the restored data with the matching build before updating.",
      );
  }
  let confirmed = false;
  return {
    bootId,
    release,
    commit,
    confirm() {
      if (!commit) return;
      const storage = identity(dataDir, configDir, app);
      if (
        prior?.commit !== commit ||
        prior.storage !== storage ||
        prior.reader !== ships
      ) {
        storeReceipt(dataDir, path, {
          schema: 1,
          app,
          line,
          epoch: leave,
          reader: ships,
          commit,
          storage,
        });
      }
      confirmed = true;
    },
    current() {
      if (!confirmed || !commit) return false;
      const live = readJson(path) as Partial<Receipt>;
      return (
        live?.schema === 1 &&
        live.app === app &&
        live.line === line &&
        live.epoch === leave &&
        live.reader === ships &&
        live.commit === commit &&
        live.storage === identity(dataDir, configDir, app)
      );
    },
  };
}

export function prepareStartup(
  root: string,
  app: string,
  dataDir: string,
  configDir: string,
) {
  const build = import.meta.url.endsWith(".ts")
    ? { release: localRelease(root, app), commit: null }
    : readBuild(root, app);
  return startupCheck(dataDir, configDir, build.release, build.commit);
}
