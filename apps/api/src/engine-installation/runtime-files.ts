import { readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  fileIdentity,
  normalizedPath,
} from "../memory-assessment/fingerprint.js";
import type { FileIdentity } from "../memory-assessment/receipt.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";
import { sortedByKey } from "../utils/sort.js";

function namesIn(directory: string) {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function llamaPaths(binaryPath: string) {
  const directory = dirname(normalizedPath(binaryPath));
  const library =
    /^(?:lib)?(?:ggml|llama|mtmd).*(?:\.so(?:\.\d+)*|\.dylib|\.dll)$/i;
  return namesIn(directory)
    .filter((name) => library.test(name))
    .map((name) => resolve(directory, name));
}

export function pythonMetadataPaths(root: string) {
  const lib = resolve(root, "lib");
  const sites =
    process.platform === "win32"
      ? [resolve(root, "Lib", "site-packages")]
      : namesIn(lib)
          .filter((name) => /^python\d+\.\d+t?$/.test(name))
          .map((name) => resolve(lib, name, "site-packages"));
  return sites.flatMap((site) =>
    namesIn(site)
      .filter((name) =>
        /^(vllm|sglang|sglang_kt|kt_kernel)-.+\.dist-info$/i.test(name),
      )
      .map((name) => resolve(site, name, "METADATA")),
  );
}

function pythonPaths(binaryPath: string) {
  const bin = dirname(binaryPath);
  const root = dirname(bin);
  return [
    resolve(bin, "python"),
    resolve(bin, "python3"),
    resolve(bin, "python.exe"),
    resolve(root, "pyvenv.cfg"),
    resolve(root, "freeze.txt"),
    ...pythonMetadataPaths(root),
  ];
}

function runtimePaths(binaryPath: string, python: boolean) {
  return [
    binaryPath,
    ...(python ? pythonPaths(binaryPath) : llamaPaths(binaryPath)),
  ];
}

export function runtimeFileIdentities(
  binaryPath: string,
  python: boolean,
): FileIdentity[] {
  if (!fileIdentity(binaryPath)) return [];
  const files = new Map<string, FileIdentity>();
  for (const path of runtimePaths(binaryPath, python)) {
    const entry = fileIdentity(path);
    if (entry) files.set(entry.path, entry);
  }
  return sortedByKey([...files.values()], (entry) => entry.path);
}

export function runtimeFingerprint(binaryPath: string, python: boolean) {
  try {
    if (!binaryPath || !statSync(binaryPath).isFile()) return null;
    const files = runtimePaths(binaryPath, python)
      .sort()
      .map((path) => {
        const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
        if (!stat?.isFile()) return null;
        return [
          path,
          normalizedPath(path),
          stat.dev,
          stat.ino,
          stat.size,
          stat.mtimeNs,
          stat.ctimeNs,
        ].map(String);
      });
    return canonicalJsonDigest(files);
  } catch {
    return null;
  }
}

export function catalogFingerprint(binaryPath: string, parserId: string) {
  return runtimeFingerprint(
    binaryPath,
    parserId === "vllm-help" || parserId === "sglang-help",
  );
}
