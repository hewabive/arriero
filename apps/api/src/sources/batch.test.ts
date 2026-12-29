import {
  SourceBatchSchema,
  SourceBatchRequestSchema,
  type SourceBatchRequest,
} from "@arriero/core";
import assert from "node:assert/strict";
import {
  mkdirSync,
  existsSync,
  writeFileSync,
  symlinkSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { config } from "../config.js";
import { registerSourceRepositoryRoutes } from "../routes/source-repositories.routes.js";
import { getActiveJob } from "../jobs/registry.js";
import {
  createLlamaOriginRepository,
  runFixtureGit as git,
} from "../test/llama-origin.js";
import { hashHelpBlock } from "../arguments/generated-help.js";
import { edition } from "../test/help-editions.js";
import { cloneSourceRepository } from "./operations.js";
import { listPublishers, sourcePublishers } from "./publishers.js";
import { sourceRepositoryPath } from "./repository.js";
import { getSourceRepositoryDriftReport } from "./drift.js";
import { publisherCoverage } from "./publisher-coverage.js";

const app = new Hono();
registerSourceRepositoryRoutes(app);
const root = join(config.runtimeDir, "help-publishers");
const base = "/api/source-batches";
function post(data: unknown, url = base) {
  return app.request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}
async function batch(input: SourceBatchRequest) {
  const response = await post(input);
  assert.equal(response.status, 202);
  const job = SourceBatchSchema.parse((await response.json()).data);
  await getActiveJob("source-batch")?.completion;
  return SourceBatchSchema.parse(
    (await (await app.request(base + "/" + job.id)).json()).data,
  );
}
function commit(path: string, name: string) {
  git(path, ["add", "."]);
  git(path, ["commit", "--allow-empty", "-m", name]);
  return git(path, ["rev-parse", "HEAD"]);
}
function remote(name: string) {
  const dir = createLlamaOriginRepository(name);
  const series = {
    schema: 1,
    protocol: 1,
    id: "example/" + name,
    component: "vllm",
    locale: "ru",
    publisher: "example",
    title: name,
  };
  writeFileSync(join(dir, "series.json"), JSON.stringify(series));
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({ schema: 1, releases: [] }),
  );
  commit(dir, "publisher");
  return { dir, series, origin: pathToFileURL(dir).href };
}
test("explicit publisher registration, validated clone, fast-forward and forget preserve local files", async () => {
  const { origin, dir, series } = remote("publisher");
  const directory = "publisher";
  const path = join(root, directory);
  const input = {
    action: "clone",
    origin,
    directory,
    component: "vllm",
  } as const;
  assert.equal(
    (await batch({ ...input, component: "sglang" })).status,
    "failed",
  );
  assert.equal(existsSync(path), false);
  assert.equal((await batch(input)).status, "succeeded");
  assert.equal((await batch(input)).status, "failed");
  const old = git(path, ["rev-parse", "HEAD"]);
  const next = commit(dir, "new release");
  git(dir, ["tag", "-a", "edition/v1/r1", "-m", "release"]);
  const check = await batch({ action: "check", directory });
  assert.equal(check.items[0]?.remote?.newTags, 1);
  assert.equal(git(path, ["rev-parse", "HEAD"]), old);
  assert.equal(git(path, ["tag", "-l"]), "");
  assert.equal(
    (await batch({ action: "sync", directory })).items[0]?.after,
    next,
  );
  assert.equal(git(path, ["rev-parse", "edition/v1/r1^{commit}"]), next);
  writeFileSync(join(path, "unsaved.md"), "private");
  assert.equal(
    (await batch({ action: "sync", directory })).items[0]?.status,
    "skipped",
  );
  assert.equal(
    (await batch({ action: "forget", directory, seriesId: series.id })).status,
    "succeeded",
  );
  assert.equal(sourcePublishers().length, 0);
  assert.equal(
    (await listPublishers()).find((p) => p.directory === directory)?.registered,
    false,
  );
  assert.equal(
    (await batch({ ...input, action: "register" })).status,
    "succeeded",
  );
  assert.equal(readFileSync(join(path, "unsaved.md"), "utf8"), "private");
  const personal = commit(path, "local work");
  assert.equal(
    (await batch({ action: "sync", directory })).items[0]?.after,
    personal,
  );
  commit(dir, "upstream work");
  assert.equal((await batch({ action: "sync", directory })).status, "failed");
  assert.equal(git(path, ["rev-parse", "HEAD"]), personal);
  git(dir, ["tag", "-f", "edition/v1/r1"]);
  assert.equal(
    (await batch({ action: "check", directory })).items[0]?.remote
      ?.differentTags,
    1,
  );
  assert.match(
    (await batch({ action: "sync", directory })).items[0]!.message,
    /Moved tag/,
  );
  assert.equal(git(path, ["rev-parse", "edition/v1/r1^{commit}"]), next);
});

test("detached llama.cpp fetches tags, checks are local to the selected commit and failures stay independent", async () => {
  const dir = createLlamaOriginRepository("engine-origin");
  const origin = pathToFileURL(dir).href;
  mkdirSync(join(dir, "tools/server"), { recursive: true });
  mkdirSync(join(dir, "common"));
  const block =
    "<!-- HELP_START -->\n| `--first` | first |\n<!-- HELP_END -->\n";
  writeFileSync(join(dir, "tools/server/README.md"), block);
  writeFileSync(join(dir, "common/arg.cpp"), '{"--first"}');
  const sourceCommit = commit(dir, "first table");
  git(dir, ["tag", "b1"]);
  await cloneSourceRepository("llama-cpp", { originUrl: origin, branch: null });
  const path = sourceRepositoryPath("llama-cpp");
  git(path, ["checkout", "--detach", "b1"]);
  const old = git(path, ["rev-parse", "HEAD"]);
  writeFileSync(
    join(dir, "tools/server/README.md"),
    block.replaceAll("first", "second"),
  );
  const next = commit(dir, "next build");
  git(dir, ["tag", "b2"]);
  const result = await batch({ action: "sync" });
  assert.equal(
    result.items.find((i) => i.sourceId === "llama-cpp")?.status,
    "succeeded",
  );
  assert.equal(
    result.items.find((i) => i.sourceId === "sglang")?.status,
    "skipped",
  );
  assert.equal(git(path, ["rev-parse", "HEAD"]), old);
  assert.equal(git(path, ["rev-parse", "b2"]), next);
  assert.deepEqual(
    (await getSourceRepositoryDriftReport("llama-cpp")).sections.map(
      (s) => s.id,
    ),
    ["capability-endpoints", "rpc-server-flags"],
  );
  const pack = createLlamaOriginRepository("package");
  mkdirSync(join(pack, "source"));
  writeFileSync(join(pack, "source/server-help.generated.md"), block);
  const packageCommit = commit(pack, "package");
  const release = edition({
    component: "llama.cpp",
    distribution: "llama.cpp",
    entrypoint: "llama-server",
    target: { version: "b1" },
    sourceCommit,
    sourceHash: hashHelpBlock(block),
  });
  const index = {
    schema: 1 as const,
    releases: [{ ...release, packageCommit }],
  };
  assert.equal(
    (await publisherCoverage(pack, index, "llama.cpp"))?.sameBlock,
    true,
  );
  git(path, ["checkout", "--detach", "b2"]);
  const changes = await publisherCoverage(pack, index, "llama.cpp");
  assert.equal(changes?.commitsSince, 1);
  assert.equal(changes?.missingRows, 1);
  assert.equal(changes?.sameBlock, false);
  assert.match(changes?.diff ?? "", /--second/);
  writeFileSync(join(path, "private.txt"), "local changes");
  assert.equal(
    (await batch({ action: "sync", sourceId: "llama-cpp" })).items[0]?.status,
    "skipped",
  );
  git(path, ["remote", "set-url", "origin", origin + "-changed"]);
  assert.equal(
    (await batch({ action: "check", sourceId: "llama-cpp" })).status,
    "failed",
  );
});
test("publisher changes are reviewed before moving main and maintenance branches are left alone", async () => {
  const { origin, dir, series } = remote("second");
  const directory = "second",
    path = join(root, directory);
  await batch({ action: "clone", component: "vllm", directory, origin });
  const head = git(path, ["rev-parse", "HEAD"]);
  git(path, ["checkout", "--detach", "HEAD"]);
  assert.equal(
    (await batch({ action: "sync", directory })).items[0]?.status,
    "skipped",
  );
  git(path, ["checkout", "main"]);
  writeFileSync(
    join(dir, "series.json"),
    JSON.stringify({ ...series, locale: "fr" }),
  );
  commit(dir, "changed collection");
  assert.match(
    (await batch({ action: "sync", directory })).items[0]!.message,
    /identity/,
  );
  assert.equal(git(path, ["rev-parse", "HEAD"]), head);
});
test("registration refuses traversal, linked directories, moved package tags and reserved worktrees", async () => {
  const { dir, origin } = remote("unsafe");
  const data = {
    action: "register",
    component: "vllm",
    origin,
    directory: "linked",
  } as const;
  for (const directory of ["..", "/tmp", "worktrees", "a/b", ".git", "a\\b"])
    assert.equal((await post({ ...data, directory })).status, 400);
  assert.equal(
    SourceBatchRequestSchema.safeParse({
      action: "sync",
      directory: "publisher",
      sourceId: "vllm",
    }).success,
    false,
  );
  mkdirSync(root, { recursive: true });
  symlinkSync(dir, join(root, data.directory));
  assert.equal((await batch(data)).status, "failed");
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({
      schema: 1,
      releases: [{ ...edition({}), packageCommit: "c".repeat(40) }],
    }),
  );
  commit(dir, "invalid tag");
  assert.match(
    (await batch({ ...data, action: "clone", directory: "invalid" })).items[0]!
      .message,
    /tag/,
  );
});
test("only one active batch, cancellation is scoped to its ID", async () => {
  const response = await post({ action: "check" });
  const id = (await response.json()).data.id;
  assert.equal((await post({ action: "sync" })).status, 409);
  assert.equal((await post({}, base + "/wrong/cancel")).status, 404);
  await post({}, base + "/" + id + "/cancel");
  await getActiveJob("source-batch")?.completion;
  const job = (await (await app.request(base + "/latest")).json()).data;
  assert.equal(job.status, "canceled");
});
test("Python coverage sees older patch gaps, skips prereleases and reports tag conflicts", async () => {
  const dir = createLlamaOriginRepository("python");
  mkdirSync(join(dir, "vllm/engine"), { recursive: true });
  writeFileSync(join(dir, "vllm/engine/arg_utils.py"), "");
  const one = commit(dir, "release 1");
  git(dir, ["tag", "v1.0"]);
  for (const version of ["v1.0.1", "v2.0", "v3.0rc1"]) {
    commit(dir, version);
    git(dir, ["tag", version]);
  }
  await cloneSourceRepository("vllm", {
    originUrl: pathToFileURL(dir).href,
    branch: null,
  });
  const report = await publisherCoverage(
    dir,
    {
      schema: 1,
      releases: ["1.0", "2.0"].map((version) => ({
        ...edition({ target: { version }, sourceCommit: one }),
        packageCommit: one,
      })),
    },
    "vllm",
  );
  assert.deepEqual(report?.gaps, ["v1.0.1"]);
  assert.deepEqual(report?.conflicts, ["v2.0"]);
  assert.equal(report?.latestTag, "v2.0");
});
