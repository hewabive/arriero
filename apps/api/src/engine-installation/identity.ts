import {
  EngineInstallationIdentitySchema,
  LlamaHelpEvidenceSchema,
  type EngineInstallationIdentity,
  type InstanceKind,
} from "@arriero/core";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import { helpEnvironment } from "../arguments/binary-discovery.js";
import { environmentEntrypoint } from "../envs/paths.js";
import { environmentSpecForBinaryPath } from "../envs/repository.js";
import { environmentLayoutError } from "../envs/validation.js";
import { isExactGitRepository, runGit, tryGit } from "../git/process.js";
import { logger } from "../logger.js";
import { atomicWriteFile } from "../utils/atomic-write.js";
import { llamaBaseRelease } from "./base-release.js";
import { readLlamaHelpEvidence } from "./llama-help.js";
import { pythonMetadataPaths, runtimeFingerprint } from "./runtime-files.js";

const execFileAsync = promisify(execFile);

function buildRecordPath(path: string) {
  return resolve(dirname(path), `.${basename(path)}.arriero-build.json`);
}

export async function captureBuildSource(repo: string) {
  if (!(await isExactGitRepository(repo))) return null;
  try {
    const commit = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    const tag = await tryGit(repo, [
      "describe",
      "--tags",
      "--exact-match",
      commit,
    ]);
    const status = await runGit(repo, ["status", "--porcelain"]);
    const dirty = !!status.stdout.trim();
    const baseRelease = dirty
      ? undefined
      : await llamaBaseRelease(repo, commit);
    return { commit, tag, dirty, baseRelease };
  } catch (err) {
    logger.warn({ err, repo }, "Could not identify build source");
    return null;
  }
}

async function llamaVersion(path: string) {
  try {
    const { stdout, stderr } = await execFileAsync(path, ["--version"], {
      timeout: 2500,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      env: helpEnvironment(path),
      encoding: "utf8",
    });
    const output = `${stdout}\n${stderr}`;
    const match =
      /^version:\s*b?(\d+)\s+\(([0-9a-f]{7,40})\)\s*$/im.exec(output) ??
      /^version:\s*\S+\s+\(build (\d+), commit ([0-9a-f]{7,40})\)\s*$/im.exec(
        output,
      );
    return match
      ? { version: `b${match[1]}`, commit: match[2]!.toLowerCase() }
      : null;
  } catch {
    return null;
  }
}

function unknown(
  kind: InstanceKind,
  entrypoint: string,
  fingerprint: string | null,
): EngineInstallationIdentity {
  return {
    kind,
    entrypoint,
    fingerprint,
    distribution: null,
    version: null,
    commit: null,
    tag: null,
    dirty: null,
    dependencies: {},
    evidence: "unknown",
  };
}

export async function publishBuildIdentity(
  path: string,
  repo: string,
  before: Awaited<ReturnType<typeof captureBuildSource>>,
) {
  if (!before) return;
  const after = await captureBuildSource(repo);
  if (!after || before.commit !== after.commit) return;
  const fingerprint = runtimeFingerprint(path, false);
  if (!fingerprint) return;
  const version = await llamaVersion(path);
  if (
    !version ||
    !after.commit.startsWith(version.commit) ||
    fingerprint !== runtimeFingerprint(path, false)
  )
    return;
  const record: EngineInstallationIdentity = {
    ...unknown("llama-server", resolve(path), fingerprint),
    commit: after.commit,
    ...(isDeepStrictEqual(before.baseRelease, after.baseRelease) &&
    after.baseRelease
      ? { baseRelease: after.baseRelease }
      : {}),
    dirty: before.dirty || after.dirty,
    tag: before.tag === after.tag ? after.tag : null,
    version: version.version,
    distribution: "llama.cpp",
    evidence: "build",
  };
  const help = record.dirty
    ? null
    : await readLlamaHelpEvidence(repo, after.commit);
  if (fingerprint !== runtimeFingerprint(path, false)) return;
  atomicWriteFile(
    buildRecordPath(path),
    JSON.stringify(help ? { ...record, help } : record) + "\n",
  );
}

function readSmallFile(path: string, limit: number) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > limit)
    throw new Error(`Invalid installation metadata: ${path}`);
  return readFileSync(path, "utf8");
}

function buildRecord(path: string, fingerprint: string) {
  const recordPath = buildRecordPath(path);
  if (!existsSync(recordPath)) return null;
  try {
    const raw = JSON.parse(readSmallFile(recordPath, 16384));
    const value = EngineInstallationIdentitySchema.parse(raw);
    const evidence = LlamaHelpEvidenceSchema.safeParse(raw.help);
    return value.evidence === "build" &&
      value.kind === "llama-server" &&
      value.entrypoint === path &&
      value.fingerprint === fingerprint
      ? {
          identity: value,
          help:
            evidence.success && evidence.data.commit === value.commit
              ? evidence.data
              : null,
        }
      : null;
  } catch {
    return null;
  }
}

export function recordedBuildHelp(identity: EngineInstallationIdentity) {
  if (
    !identity.fingerprint ||
    identity.evidence !== "build" ||
    identity.dirty !== false
  )
    return null;
  const record = buildRecord(identity.entrypoint, identity.fingerprint);
  return record && isDeepStrictEqual(identity, record.identity)
    ? record.help
    : null;
}

function pythonIdentity(
  base: EngineInstallationIdentity,
): EngineInstallationIdentity {
  const path = base.entrypoint;
  const spec = environmentSpecForBinaryPath(path);
  const root = dirname(dirname(path));
  const pins = new Map<string, string>();
  function pin(name: string, version: string) {
    const key = name.toLowerCase().replaceAll("_", "-");
    if (pins.has(key) && pins.get(key) !== version)
      throw new Error(`Conflicting pins for ${key}`);
    pins.set(key, version);
  }
  if (spec) {
    if (
      environmentEntrypoint(spec) !== path ||
      spec.engine !== base.kind ||
      environmentLayoutError(spec)
    )
      return base;
    for (const line of readSmallFile(
      resolve(root, "freeze.txt"),
      4 * 1024 * 1024,
    ).split(/\r?\n/)) {
      const match = /^(vllm|sglang|sglang[-_]kt|kt[-_]kernel)==([^\s]+)$/i.exec(
        line.trim(),
      );
      if (match) pin(match[1]!, match[2]!);
    }
  }
  for (const metadata of pythonMetadataPaths(root)) {
    const headers = readSmallFile(metadata, 2 * 1024 * 1024).split(
      /\r?\n\r?\n/,
      1,
    )[0]!;
    const name = /^Name: (\S+)/im.exec(headers)?.[1];
    const version = /^Version: (\S+)/im.exec(headers)?.[1];
    if (!name || !version) return base;
    pin(name, version);
  }
  const distribution =
    base.kind === "vllm"
      ? "vllm"
      : base.kind === "ktransformers"
        ? "sglang-kt"
        : "sglang";
  const version = pins.get(distribution);
  if (
    !version ||
    (distribution !== "vllm" && pins.has("sglang") && pins.has("sglang-kt"))
  )
    return base;
  const dependencies: Record<string, string> = {};
  if (distribution === "sglang-kt") {
    const kernel = pins.get("kt-kernel");
    if (!kernel || kernel !== version) return base;
    dependencies["kt-kernel"] = kernel;
  }
  return {
    ...base,
    distribution,
    version,
    dependencies,
    evidence: spec ? "environment" : "metadata",
  };
}

export async function identifyInstallation(
  kind: InstanceKind,
  binaryPath: string,
): Promise<EngineInstallationIdentity> {
  const path = binaryPath ? resolve(binaryPath) : "";
  const python =
    kind === "sglang" || kind === "vllm" || kind === "ktransformers";
  const fingerprint = runtimeFingerprint(path, python);
  const base = unknown(kind, path, fingerprint);
  if (!fingerprint || kind === "rpc-worker" || kind === "openai-server")
    return base;
  try {
    if (python) return pythonIdentity(base);
    const record = buildRecord(path, fingerprint);
    if (record) return record.identity;
    const version = await llamaVersion(path);
    if (fingerprint !== runtimeFingerprint(path, false))
      return unknown(kind, path, null);
    return version
      ? { ...base, ...version, distribution: "llama.cpp", evidence: "version" }
      : base;
  } catch (err) {
    logger.warn({ err, path }, "Could not identify engine installation");
    return base;
  }
}
