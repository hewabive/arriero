import { mkdtempSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { assertGitRemoteUrl, runGit } from "../git/process.js";
import { logger } from "../logger.js";

const maxFile = 4 * 1024 * 1024;
const maxPayload = 32 * 1024 * 1024;
const maxFiles = 4098;

export const stagingPrefix = ".component-stage-";

type Blob = { name: string; id: string; size: number };

type PathPolicy = (path: string, isDirectory: boolean) => boolean;

function parseTree(output: string, allowed: PathPolicy): Blob[] {
  const blobs: Blob[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const row of output.split("\0")) {
    if (!row) continue;
    const match = /^(\d+) (\w+) ([0-9a-f]{40}) +(-|\d+)\t([\x20-\x7e]+)$/.exec(
      row,
    );
    if (!match) throw new Error("Malformed Git tree");
    const [, mode, type, id, size, name] = match;
    if (
      !name ||
      !id ||
      seen.has(name) ||
      !name
        .split("/")
        .every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) ||
      !allowed(name, type === "tree")
    )
      throw new Error("Unexpected path in component tree");
    seen.add(name);
    if (mode === "040000" && type === "tree") continue;
    if (mode !== "100644" || type !== "blob" || size === "-")
      throw new Error("Component files must be regular non-executable blobs");
    const length = Number(size);
    total += length;
    if (
      !Number.isSafeInteger(length) ||
      length > maxFile ||
      total > maxPayload ||
      blobs.length >= maxFiles
    )
      throw new Error("Oversized component payload");
    blobs.push({ name, id, size: length });
  }
  if (!blobs.length) throw new Error("Missing component data");
  return blobs;
}

export class GitDataSource {
  constructor(
    private readonly dir: string,
    private readonly origin: string,
    private readonly signal: AbortSignal,
  ) {}

  private async git(
    args: string[],
    options: Parameters<typeof runGit>[2] = {},
  ) {
    return runGit(
      this.dir,
      [
        "--no-replace-objects",
        "--git-dir=.",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "protocol.ssh.allow=always",
        "-c",
        "protocol.file.allow=" +
          (this.origin.startsWith("file:") ? "always" : "never"),
        "-c",
        "fetch.fsckObjects=true",
        ...args,
      ],
      {
        timeoutMs: 120000,
        isolateRepository: true,
        signal: this.signal,
        killProcessGroup: true,
        ...options,
      },
    );
  }

  async fetch(ref: string) {
    await this.git([
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--depth=1",
      "--",
      this.origin,
      ref,
    ]);
    const oid = (
      await this.git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])
    ).stdout.trim();
    if (!/^[a-f0-9]{40}$/.test(oid)) throw new Error("Expected a Git commit");
    return oid;
  }

  async remoteCommit(ref: string) {
    const peeled = ref + "^{}";
    const output = await this.git([
      "ls-remote",
      "--",
      this.origin,
      ref,
      peeled,
    ]);
    const refs = new Map(
      output.stdout
        .trim()
        .split("\n")
        .map((line) => {
          const [oid, name] = line.split("\t");
          return [name, oid] as const;
        }),
    );
    return refs.has(ref) ? (refs.get(peeled) ?? refs.get(ref)) : undefined;
  }

  private async blobs(items: Blob[]) {
    const chunks: Buffer[] = [];
    await this.git(["cat-file", "--batch"], {
      input: items.map((item) => item.id + "\n").join(""),
      maxOutputBytes: maxPayload + maxFiles * 128,
      onStdoutBytes: (chunk) => chunks.push(chunk),
    });
    const output = Buffer.concat(chunks);
    let offset = 0;
    const data = new Map<string, Buffer>();
    for (const item of items) {
      const header = Buffer.from(`${item.id} blob ${item.size}\n`);
      if (!output.subarray(offset, offset + header.length).equals(header))
        throw new Error("Unexpected Git object header");
      offset += header.length;
      data.set(item.name, output.subarray(offset, offset + item.size));
      offset += item.size;
      if (output[offset++] !== 10) throw new Error("Truncated Git blob");
    }
    if (offset !== output.length) throw new Error("Unexpected Git object data");
    return data;
  }

  async readIndex(commit: string) {
    const result = await this.git([
      "ls-tree",
      "-lz",
      commit,
      "--",
      "index.json",
      "series.json",
    ]);
    const data = await this.blobs(
      parseTree(
        result.stdout,
        (path, tree) =>
          !tree && (path === "index.json" || path === "series.json"),
      ),
    );
    const read = (name: string): unknown => {
      const blob = data.get(name);
      if (!blob) throw new Error("Missing " + name);
      if (name === "series.json" && blob.length > 16384)
        throw new Error("Oversized series descriptor");
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob));
    };
    const series = data.has("series.json") ? read("series.json") : null;
    if (data.has("series.json") && series === null)
      throw new Error("Invalid series descriptor");
    return { index: read("index.json"), series };
  }

  async materialize(commit: string, root: string, allowed: PathPolicy) {
    const tree = await this.git(["ls-tree", "-rtzl", commit]);
    const items = parseTree(tree.stdout, allowed);
    const data = await this.blobs(items);
    this.signal.throwIfAborted();
    const directories = new Set(
      [...data.keys()].map((name) => dirname(join(root, name))),
    );
    for (const path of directories) await mkdir(path, { recursive: true });
    for (const [name, bytes] of data) {
      this.signal.throwIfAborted();
      await writeFile(join(root, name), bytes, {
        flag: "wx",
        mode: 0o600,
        signal: this.signal,
      });
    }
  }
}

export async function withGitStage<T>(
  root: string,
  origin: string,
  signal: AbortSignal,
  work: (git: GitDataSource, stage: string) => Promise<T>,
) {
  assertGitRemoteUrl(origin, { allowFile: true });
  signal.throwIfAborted();
  const stage = mkdtempSync(join(root, stagingPrefix));
  try {
    const dir = join(stage, "objects.git");
    await runGit(stage, ["init", "--bare", "--template=", dir], {
      signal,
      isolateRepository: true,
      killProcessGroup: true,
    });
    return await work(new GitDataSource(dir, origin, signal), stage);
  } finally {
    await rm(stage, { recursive: true, force: true }).catch((err) =>
      logger.warn({ err, stage }, "Staging cleanup deferred to restart"),
    );
  }
}
