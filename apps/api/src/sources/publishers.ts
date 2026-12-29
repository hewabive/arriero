import {
  HelpSeriesSchema,
  SourcePublisherSchema,
  SourcePublishersSchema,
  type SourceBatchRequest,
  type PublisherProbeRequest,
  type SourcePublisher,
  type SourcePublisherStatus,
  type HelpComponent,
} from "@arriero/core";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { validateIndex } from "../components/publication.js";
import { checkedDirectory } from "../engine-help/editions.js";
import {
  assertGitRemoteUrl,
  isExactGitRepository,
  redactGitOutput,
  runGit,
} from "../git/process.js";
import { readSettings, writeSettings } from "../settings/store.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { localGit, readTags } from "./checkout-sync.js";
import { probePublisher, publisherCoverage } from "./publisher-coverage.js";
import { LLAMA_CPP_SOURCE_ID } from "./registry.js";

const root = join(config.runtimeDir, "help-publishers");
export function engineSource(component: HelpComponent) {
  return component === "llama.cpp" ? LLAMA_CPP_SOURCE_ID : component;
}
export function sourcePublishers() {
  return readSettings().sourcePublishers ?? [];
}

export function sourceError(err: unknown) {
  return redactGitOutput(
    err instanceof Error ? err.message : String(err),
  ).slice(0, 1024);
}

function publisherPath(directory: string) {
  const safe = SourcePublisherSchema.shape.directory.parse(directory);
  checkedDirectory(root);
  const path = join(root, safe);
  checkedDirectory(path);
  return path;
}

export async function publisherIndex(
  path: string,
  commit: string,
  component: HelpComponent,
  expected?: SourcePublisher["series"],
) {
  const series = HelpSeriesSchema.parse(
    JSON.parse(await localGit(path, "show", commit + ":series.json")),
  );
  if (
    series.component !== component ||
    (expected && !isDeepStrictEqual(expected, series))
  )
    throw new Error(
      "Publisher identity or descriptor changed. Review the repository before registering it again.",
    );
  const index = validateIndex(
    JSON.parse(await localGit(path, "show", commit + ":index.json")),
    component,
  );
  const tags = await readTags(path);
  for (const entry of index.releases) {
    if (tags.get("help/" + entry.id) !== entry.packageCommit)
      throw new Error("Missing or moved package tag for " + entry.id);
  }
  return { series, index };
}

async function inspect(
  path: string,
  directory: string,
  expected?: SourcePublisher,
) {
  if (
    !checkedDirectory(path) ||
    !checkedDirectory(join(path, ".git")) ||
    !(await isExactGitRepository(path))
  )
    throw new Error("Expected a standalone publisher clone");
  const origin = await localGit(path, "remote", "get-url", "origin");
  assertGitRemoteUrl(origin, { allowFile: true, allowHttp: true });
  if (expected && origin !== expected.origin)
    throw new Error("Publisher origin differs from the registered URL");
  const [commit, branch, dirty, main] = await Promise.all([
    localGit(path, "rev-parse", "HEAD"),
    localGit(path, "branch", "--show-current"),
    localGit(path, "status", "--porcelain", "--untracked-files=normal"),
    localGit(path, "rev-parse", "refs/heads/main"),
  ]);
  const series =
    expected?.series ??
    HelpSeriesSchema.parse(
      JSON.parse(await localGit(path, "show", main + ":series.json")),
    );
  const { index } = await publisherIndex(path, main, series.component, series);
  const spec = SourcePublisherSchema.parse({ directory, origin, series });
  return { spec, index, commit, branch: branch || null, dirty: !!dirty };
}

export async function publisherStatus(
  spec: SourcePublisher,
  withCoverage = true,
): Promise<SourcePublisherStatus> {
  const base = {
    ...spec,
    repoPath: join(root, spec.directory),
    registered: true,
    commit: null,
    branch: null,
    coverage: null,
    coverageError: null,
    error: null,
  };
  try {
    const path = publisherPath(spec.directory);
    if (!checkedDirectory(path)) return { ...base, state: "missing" };
    const value = await inspect(path, spec.directory, spec);
    const status: SourcePublisherStatus = {
      ...base,
      state: value.dirty ? "dirty" : "ready",
      branch: value.branch,
      commit: value.commit,
    };
    if (withCoverage) {
      try {
        status.coverage = await publisherCoverage(
          path,
          value.index,
          spec.series.component,
        );
      } catch (err) {
        status.coverageError = sourceError(err);
      }
    }
    return status;
  } catch (err) {
    return { ...base, state: "invalid", error: sourceError(err) };
  }
}

export async function listPublishers() {
  const specs = sourcePublishers();
  const registered = await mapWithConcurrency(specs, 3, (spec) =>
    publisherStatus(spec),
  );
  if (!checkedDirectory(root)) return registered;
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        SourcePublisherSchema.shape.directory.safeParse(d.name).success &&
        !specs.some((s) => s.directory === d.name),
    )
    .slice(0, 64);
  const found = await mapWithConcurrency(dirs, 3, async (d) => {
    const path = join(root, d.name);
    if (
      !lstatSync(join(path, "series.json"), { throwIfNoEntry: false })?.isFile()
    )
      return [];
    try {
      const { spec, commit, branch, dirty } = await inspect(path, d.name);
      const row: SourcePublisherStatus = {
        ...spec,
        registered: false,
        repoPath: path,
        commit,
        branch,
        state: dirty ? "dirty" : "ready",
        coverage: null,
        coverageError: null,
        error: null,
      };
      return [row];
    } catch (err) {
      logger.debug(
        { directory: d.name, error: sourceError(err) },
        "Ignoring an unregistered publisher candidate",
      );
      return [];
    }
  });
  return [...registered, ...found.flat()];
}

type Registration = Extract<SourceBatchRequest, { component: HelpComponent }>;
export async function attachPublisher(
  input: Registration,
  signal: AbortSignal,
) {
  const { directory, origin, component } = input;
  const path = publisherPath(directory);
  assertGitRemoteUrl(origin, { allowFile: true, allowHttp: true });
  const previous = sourcePublishers().find((s) => s.directory === directory);
  if (
    previous &&
    (previous.origin !== origin || previous.series.component !== component)
  )
    throw new Error("Directory already registered");
  const register = async (source: string) => {
    const { spec } = await inspect(source, directory, previous);
    if (spec.origin !== origin || spec.series.component !== component)
      throw new Error("Publisher engine or origin mismatch");
    signal.throwIfAborted();
    const items = sourcePublishers();
    if (
      !isDeepStrictEqual(
        previous,
        items.find((s) => s.directory === directory),
      )
    )
      throw new Error("Publisher settings changed");
    const publishers = SourcePublishersSchema.parse(
      previous ? items : [...items, spec],
    );
    if (source !== path) {
      if (lstatSync(path, { throwIfNoEntry: false }))
        throw new Error("Publisher directory already exists");
      renameSync(source, path);
    }
    if (!previous)
      writeSettings({ ...readSettings(), sourcePublishers: publishers });
    return spec.series.id;
  };
  if (input.action === "register") return register(path);
  if (checkedDirectory(path))
    throw new Error(
      "Directory already exists. Register the existing checkout instead.",
    );
  mkdirSync(root, { recursive: true });
  const stage = mkdtempSync(join(root, ".publisher-clone-"));
  try {
    await runGit(
      root,
      [
        "clone",
        "--template=",
        "--no-local",
        "--branch",
        "main",
        "--tags",
        "--",
        origin,
        stage,
      ],
      {
        isolateRepository: true,
        timeoutMs: 1800000,
        killProcessGroup: true,
        signal,
      },
    );
    return await register(stage);
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
}

export function forgetPublisher(directory: string, seriesId: string) {
  const items = sourcePublishers();
  if (!items.some((i) => i.directory === directory && i.series.id === seriesId))
    throw new Error("Publisher registration has changed");
  writeSettings({
    ...readSettings(),
    sourcePublishers: items.filter((i) => i.directory !== directory),
  });
}

export async function probeSourcePublisher(input: PublisherProbeRequest) {
  const spec = sourcePublishers().find(
    (s) =>
      s.directory === input.directory && s.series.component === "llama.cpp",
  );
  if (!spec) throw new Error("Select a registered llama.cpp publisher");
  const path = publisherPath(spec.directory);
  const { index } = await inspect(path, spec.directory, spec);
  const release = index.releases.find((r) => r.id === input.edition);
  if (!release) throw new Error("Publisher no longer lists this edition");
  return probePublisher(path, release, input.refId);
}
