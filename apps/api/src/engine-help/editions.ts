import {
  HELP_READER,
  HelpEditionIdSchema,
  HelpManifestSchema,
  helpEntrypoint,
  type ArgumentOption,
  type HelpComponent,
  type HelpEdition,
  type HelpSeries,
  type LlamaArgumentEngineeringDoc,
} from "@arriero/core";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { llamaReferenceOptions } from "../arguments/catalog.js";
import {
  argumentDocSlug,
  bundledLlamaArticle,
  parseEngineeringArticle,
} from "../arguments/docs.js";
import { toArgumentOption } from "../arguments/engine-reference.js";
import {
  engineArgumentSurfaceHash,
  normalizeHelpPayload,
  parseEngineArgumentExtract,
} from "../arguments/help-source.js";
import { canonicalJsonDigest } from "../utils/canonical-json.js";

export type EditionContent = HelpEdition & {
  series?: HelpSeries;
  provider: "local" | "bundled";
  articles: Map<string, LlamaArgumentEngineeringDoc>;
  options: ArgumentOption[];
  updatedAt: string;
};

const bundledVersions: Record<
  HelpComponent,
  { commit: string; version: string }
> = {
  "llama.cpp": {
    commit: "10a60cf303566e10d6a7a2774c17d2085503d87b",
    version: "b11539",
  },
  vllm: {
    commit: "db9527a46873454610df6dbedf79a36d6bf1a7f6",
    version: "0.31.0",
  },
  sglang: {
    commit: "e00930c5489053f26d86b179cee0d087f846acbb",
    version: "0.5.21",
  },
};

function sha256(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function payloadDigest(files: ReadonlyMap<string, Buffer>) {
  return canonicalJsonDigest(
    [...files.keys()].sort().map((path) => [path, sha256(files.get(path)!)]),
  );
}

export function checkedDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory())
    throw new Error("Expected a help directory without symlinks");
  return true;
}

function requireContents(path: string, names: string[]) {
  const actual = readdirSync(path);
  if (
    actual.length !== names.length ||
    actual.some((name) => !names.includes(name))
  )
    throw new Error("Unexpected files in help edition");
}

function sourceNameFor(component: HelpComponent) {
  return component === "llama.cpp"
    ? "server-help.generated.md"
    : "extract.json";
}

export function allowedHelpPath(
  component: HelpComponent,
  path: string,
  isDirectory = false,
) {
  if (isDirectory) return path === "args" || path === "source";
  return (
    path === "manifest.json" ||
    path === `source/${sourceNameFor(component)}` ||
    /^args\/[\w][\w.-]*\.md$/.test(path)
  );
}

function editionFiles(
  component: HelpComponent,
  root: string,
  bundled: boolean,
) {
  const llama = component === "llama.cpp";
  const args = join(root, bundled && llama ? "llama-server" : "args");
  const source = join(root, "source");
  const sourceName = sourceNameFor(component);
  if (!checkedDirectory(args) || !checkedDirectory(source))
    throw new Error("Help edition is missing articles or source");
  if (!bundled) {
    requireContents(root, ["manifest.json", "args", "source"]);
    requireContents(source, [sourceName]);
  }
  const files = new Map([[`source/${sourceName}`, join(source, sourceName)]]);
  const names = readdirSync(args).sort();
  if (names.length > 4096) throw new Error("Too many help articles");
  for (const name of names) {
    if (bundled && (name.startsWith("_") || name === "README.md")) continue;
    if (!allowedHelpPath(component, `args/${name}`))
      throw new Error("Unexpected help article name");
    files.set(`args/${name}`, join(args, name));
  }
  if (files.size === 1) throw new Error("Empty help edition");
  files.set(
    "manifest.json",
    bundled ? join(source, "help-source.json") : join(root, "manifest.json"),
  );
  return files;
}

const cache = new Map<string, { stamp: string; content: EditionContent }>();

function inspect(files: Map<string, string>) {
  let size = 0;
  const stamps = [];
  for (const [name, path] of files) {
    const stat = lstatSync(path, { bigint: true });
    size += Number(stat.size);
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.size > 4194304n ||
      size > 33554432
    )
      throw new Error("Invalid or oversized help payload");
    stamps.push([
      name,
      String(stat.ino),
      String(stat.ctimeNs),
      String(stat.mtimeNs),
      String(stat.size),
    ]);
  }
  return canonicalJsonDigest(stamps);
}

function parseSource(component: HelpComponent, source: string) {
  if (component === "llama.cpp")
    return {
      sourceHash: sha256(normalizeHelpPayload(source)),
      options: llamaReferenceOptions(source),
    };
  const { extract, error } = parseEngineArgumentExtract(source);
  if (
    !extract ||
    extract.engine !== component ||
    extract.entrypoint !== helpEntrypoint(component)
  )
    throw new Error(error ?? "Mismatched help extract");
  return {
    sourceHash: engineArgumentSurfaceHash(extract),
    options: extract.options.map((option) =>
      toArgumentOption(option, component === "vllm" ? "vLLM" : "SGLang"),
    ),
  };
}

function bundledManifest(
  component: HelpComponent,
  metadata: Record<string, unknown>,
  digest: string,
) {
  const commit = String(
    component === "llama.cpp" ? metadata.llamaCppCommit : metadata.commit,
  );
  const snapshot = bundledVersions[component];
  const version = snapshot.commit === commit ? snapshot.version : null;
  return HelpManifestSchema.parse({
    schema: 1,
    reader: HELP_READER,
    component,
    distribution: component,
    entrypoint: helpEntrypoint(component),
    target: { commit, ...(version ? { version } : {}) },
    compatible: [],
    revision: 1,
    sourceCommit: commit,
    extractorRevision: "bundled-1",
    sourceHash: metadata.hash,
    payloadDigest: digest,
  });
}

function loadEdition(
  component: HelpComponent,
  root: string,
  expectedId: string | null,
): EditionContent {
  const bundled = expectedId === null;
  const files = editionFiles(component, root, bundled);
  const stamp = inspect(files);
  const cached = cache.get(root);
  if (
    cached?.stamp === stamp &&
    cached.content.manifest.component === component &&
    (bundled || cached.content.id === expectedId)
  )
    return cached.content;

  const metadataPath = files.get("manifest.json")!;
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const bytes = new Map<string, Buffer>();
  for (const [name, path] of files) {
    if (name === "manifest.json") continue;
    const data = readFileSync(path);
    bytes.set(
      name,
      bundled && component === "llama.cpp" && name.startsWith("args/")
        ? Buffer.from(bundledLlamaArticle(decoder.decode(data)))
        : data,
    );
  }
  const updatedAt = lstatSync(metadataPath).mtime.toISOString();
  if (stamp !== inspect(files))
    throw new Error("Help edition changed while reading");
  const digest = payloadDigest(bytes);
  const manifest = bundled
    ? bundledManifest(component, metadata, digest)
    : HelpManifestSchema.parse(metadata);
  const id = canonicalJsonDigest(manifest);
  if (
    manifest.reader !== HELP_READER ||
    component !== manifest.component ||
    manifest.payloadDigest !== digest ||
    (expectedId && expectedId !== id)
  )
    throw new Error("Help manifest or payload mismatch");
  const { sourceHash, options } = parseSource(
    component,
    decoder.decode(bytes.get(`source/${sourceNameFor(component)}`)!),
  );
  if (sourceHash !== manifest.sourceHash)
    throw new Error("Help source hash mismatch");

  const articles = new Map<string, LlamaArgumentEngineeringDoc>();
  for (const [name, data] of bytes) {
    if (!name.startsWith("args/")) continue;
    const article = parseEngineeringArticle(
      files.get(name)!,
      decoder.decode(data),
      updatedAt,
    );
    const { primaryName, frontmatter } = article;
    if (
      name !== `args/${argumentDocSlug(primaryName)}.md` ||
      frontmatter.schema !== 1 ||
      (component !== "llama.cpp" && frontmatter.engine !== component) ||
      !Array.isArray(frontmatter.related) ||
      !frontmatter.related.every((value) => typeof value === "string") ||
      articles.has(primaryName)
    )
      throw new Error(`Invalid article: ${name}`);
    articles.set(primaryName, article);
  }
  const known = new Set(options.map((option) => option.primaryName));
  if (
    [...articles.keys()].some((name) => !known.has(name)) ||
    known.size !== options.length
  )
    throw new Error("Article names do not match the source snapshot");
  if (!bundled) {
    const documented = new Set(
      options
        .filter((o) => articles.has(o.primaryName))
        .flatMap((o) => o.names),
    );
    for (const article of articles.values()) {
      if (
        (article.frontmatter.related as string[]).some(
          (name) => !documented.has(name),
        )
      )
        throw new Error("Missing related article");
    }
  }
  const content: EditionContent = {
    id,
    manifest,
    provider: bundled ? "bundled" : "local",
    options,
    articles,
    updatedAt,
  };
  if (cache.size >= 8) cache.delete(cache.keys().next().value!);
  cache.set(root, { stamp, content });
  return content;
}

export function bundledEdition(component: HelpComponent, contentRoot: string) {
  const root =
    component === "llama.cpp"
      ? join(contentRoot, "llama-args")
      : join(contentRoot, "engine-args", component);
  return checkedDirectory(root) ? loadEdition(component, root, null) : null;
}

export function localEdition(
  component: HelpComponent,
  root: string,
  id: string,
) {
  const editions = join(root, "editions");
  const directory = join(editions, HelpEditionIdSchema.parse(id));
  if (
    !checkedDirectory(root) ||
    !checkedDirectory(editions) ||
    !checkedDirectory(directory)
  )
    return null;
  return loadEdition(component, directory, id);
}
