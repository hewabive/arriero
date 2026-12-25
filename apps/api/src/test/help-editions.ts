import {
  HelpManifestSchema,
  type HelpManifest,
  type HelpEdition,
  type EngineArgumentExtract,
} from "@arriero/core";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { engineArgumentSurfaceHash } from "../arguments/help-source.js";
import { payloadDigest } from "../engine-help/editions.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
export function edition(overrides: Partial<HelpManifest> = {}): HelpEdition {
  const manifest = HelpManifestSchema.parse({
    schema: 1,
    reader: 1,
    component: "vllm",
    distribution: "vllm",
    entrypoint: "vllm serve",
    target: { version: "1.0" },
    compatible: [],
    revision: 1,
    sourceCommit: "a".repeat(40),
    extractorRevision: "extract-1",
    sourceHash: "c".repeat(64),
    payloadDigest: "d".repeat(64),
    ...overrides,
  });
  return { id: canonicalJsonDigest(manifest), manifest };
}

export function stage(
  root: string,
  version: string,
  revision: number,
  text: string,
) {
  const extract: EngineArgumentExtract = {
    schema: 1,
    engine: "vllm",
    entrypoint: "vllm serve",
    sourceFiles: ["args.py"],
    options: ["--dtype", "--port"].map((flag) => ({
      flags: [flag],
      group: "Runtime",
      help: "help",
      choices: null,
      type: "str",
      default: null,
      action: null,
      hidden: false,
      origin: "args.py",
    })),
  };
  const files = new Map<string, Buffer>([
    ["source/extract.json", Buffer.from(JSON.stringify(extract))],
  ]);
  for (const flag of ["dtype", "port"]) {
    files.set(
      `args/${flag}.md`,
      Buffer.from(`---
schema: 1
engine: vllm
primaryName: --${flag}
title: --${flag}
summary: ${text}
related: ${flag === "dtype" ? "[--port]" : "[]"}
---
# --${flag}

${text} [Port](port.md)
`),
    );
  }
  const digest = payloadDigest(files);
  assert.equal(digest, payloadDigest(new Map([...files].reverse())));
  const release = edition({
    target: { version },
    revision,
    sourceHash: engineArgumentSurfaceHash(extract),
    payloadDigest: digest,
  });
  const directory = join(root, "vllm", "editions", release.id);
  for (const dir of ["source", "args"])
    mkdirSync(join(directory, dir), { recursive: true });
  for (const [name, data] of files) writeFileSync(join(directory, name), data);
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify(release.manifest),
  );
  return { ...release, directory };
}

export function install(root: string, version: string) {
  const bin = join(root, "bin", "vllm");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    bin,
    '#!/bin/sh\necho "usage: vllm serve [options]"\necho "Options:"\necho "  --dtype TYPE          original binary help"\n',
    { mode: 0o755 },
  );
  const info = join(root, "lib/python3.12/site-packages/vllm-test.dist-info");
  mkdirSync(info, { recursive: true });
  const metadata = join(info, "METADATA");
  writeFileSync(metadata, `Name: vllm\nVersion: ${version}\n`);
  const entry = createPathCatalogEntry({
    kind: "binary",
    name: root.split("/").at(-1)!,
    path: bin,
    engineKind: "vllm",
  });
  return {
    url:
      "/api/llama-args?" +
      new URLSearchParams({ binaryPath: bin, kind: "vllm", refId: entry.id }),
    metadata,
    bin,
    refId: entry.id,
  };
}
