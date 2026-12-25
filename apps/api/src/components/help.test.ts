import {
  HelpJobSchema,
  HelpStatusSchema,
  HelpSourcesSchema,
  type HelpOperation,
  type HelpReview,
  type HelpTarget,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { HelpRepository } from "../engine-help/repository.js";
import { identifyInstallation } from "../engine-installation/identity.js";
import { runGitSync } from "../git/process.js";
import { registerErrorHandler } from "../http-errors.js";
import { getActiveJob } from "../jobs/registry.js";
import { registerArgumentRoutes } from "../routes/arguments.routes.js";
import { registerComponentRoutes } from "../routes/components.routes.js";
import { install, stage } from "../test/help-editions.js";
import { HelpDelivery, reconcileComponents } from "./help.js";
import { helpSettings, saveHelpSettings } from "./repository.js";

type Release = NonNullable<HelpReview["release"]>;

async function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "arriero-components-"));
  const runtime = join(base, "local");
  const root = join(runtime, "vllm");
  const upstream = join(base, "origin");
  const settings = helpSettings("vllm");
  t.after(() => {
    saveHelpSettings("vllm", settings);
    rmSync(base, { recursive: true, force: true });
  });
  const { metadata, bin, refId } = install(
    join(base, "env-" + base.split("/").at(-1)),
    "1.0",
  );
  const fingerprint = (await identifyInstallation("vllm", bin)).fingerprint!;
  const target: HelpTarget = { kind: "vllm", refId, fingerprint };
  const origin = pathToFileURL(upstream).href;
  saveHelpSettings("vllm", { ...settings, origin });
  mkdirSync(upstream);
  const git = (...args: string[]) =>
    runGitSync(upstream, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "tag.gpgSign=false",
      ...args,
    ]);
  git("init", "--initial-branch=main", "--template=");
  function commit() {
    git("add", "-A");
    git("commit", "-qm", "Test data");
    return git("rev-parse", "HEAD");
  }
  function publish(revision: number, patch?: (dir: string) => void) {
    const { id, manifest, directory } = stage(
      base,
      "1.0",
      revision,
      "Исправление " + revision,
    );
    rmSync(join(upstream, "index.json"), { force: true });
    cpSync(directory, upstream, { recursive: true });
    patch?.(upstream);
    const packageCommit = commit();
    git("tag", "help/" + id, packageCommit);
    return { id, manifest, packageCommit };
  }
  function index(...releases: Release[]) {
    for (const name of readdirSync(upstream))
      if (name !== ".git")
        rmSync(join(upstream, name), { force: true, recursive: true });
    writeFileSync(
      join(upstream, "index.json"),
      JSON.stringify({ schema: 1, releases }),
    );
    return commit();
  }
  function service() {
    const help = new HelpRepository(runtime, join(base, "empty"));
    const delivery = new HelpDelivery(help);
    const app = new Hono();
    registerErrorHandler(app);
    registerArgumentRoutes(app, help);
    registerComponentRoutes(app, delivery);
    return { help, delivery, app };
  }
  const { help, delivery, app } = service();
  const run = (
    operation: HelpOperation,
    log: (line: string) => void = () => {},
  ) => delivery.run(operation, new AbortController().signal, log);
  async function check(release: Release) {
    const result = await run({ action: "check", target });
    assert.equal(result.check?.release?.id, release.id);
    return { target, review: result.review!, edition: release.id };
  }
  return {
    base,
    runtime,
    root,
    upstream,
    target,
    metadata,
    git,
    publish,
    index,
    service,
    help,
    delivery,
    app,
    run,
    check,
  };
}

function post(app: Hono, path: string, body: unknown) {
  return app.request("/api/components/help/" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function job(app: Hono, operation: HelpOperation) {
  const response = await post(app, "jobs", operation);
  assert.equal(response.status, 202);
  const started = HelpJobSchema.parse(
    ((await response.json()) as { data: unknown }).data,
  );
  await getActiveJob("component", "vllm")?.completion;
  const result = await app.request("/api/components/help/jobs/" + started.id);
  const finished = HelpJobSchema.parse(
    ((await result.json()) as { data: unknown }).data,
  );
  assert.equal(finished.status, "succeeded", finished.error ?? "");
  return finished.result!;
}

test("the reviewed tag is staged separately and activation and rollback work offline after restart", async (t) => {
  const {
    runtime,
    root,
    upstream,
    target,
    publish,
    index,
    service,
    help,
    app,
  } = await fixture(t);
  const first = publish(1);
  index(first);
  const checked = await job(app, { action: "check", target });
  assert.equal(checked.check?.reason, "exact");
  assert.equal(checked.downloaded, false);
  assert.ok(!existsSync(join(root, "editions")));
  const request = { target, review: checked.review!, edition: first.id };
  const downloaded = await job(app, { action: "download", ...request });
  assert.equal(downloaded.context.edition, null);
  assert.equal(downloaded.downloaded, true);
  assert.equal(
    (await job(app, { action: "activate", ...request })).context.edition,
    first.id,
  );
  const next = publish(2);
  index(first, next);
  const update = await job(app, { action: "check", target });
  const change = { target, review: update.review!, edition: next.id };
  const staged = await job(app, { action: "download", ...change });
  assert.equal(staged.context.edition, first.id);
  renameSync(upstream, upstream + ".offline");
  const abandoned = mkdtempSync(join(root, ".component-stage-"));
  assert.equal(reconcileComponents(runtime), 1);
  assert.ok(!existsSync(abandoned));
  const restart = service();
  const status = await restart.app.request(
    "/api/components/help/status?" + new URLSearchParams(target),
  );
  assert.equal(
    HelpStatusSchema.parse(((await status.json()) as { data: unknown }).data)
      .review,
    change.review,
  );
  const selected = await job(restart.app, { action: "activate", ...change });
  assert.equal(selected.context.edition, next.id);
  assert.equal(selected.previous, first.id);
  assert.equal((await restart.delivery.status(target)).downloaded, true);
  assert.equal(
    help.article("vllm", next.id, target, "--dtype").summary,
    "Исправление 2",
  );
  await restart.help.change({ action: "rollback", target });
  assert.equal(
    (await service().delivery.status(target)).context.edition,
    first.id,
  );
  await assert.rejects(
    restart.delivery.run(
      { action: "activate", ...change },
      new AbortController().signal,
      () => {},
    ),
    /Refresh/,
  );
  assert.ok(existsSync(join(root, "editions", next.id)));
});

test("pins, component policy and local enablement are checked again before publication", async (t) => {
  const { target, publish, index, check, run, help, app, root } =
    await fixture(t);
  const a = publish(1);
  const b = publish(2);
  index(a, b);
  const settings = helpSettings("vllm");
  const pins = [
    { distribution: "vllm" as const, version: "1.0", edition: a.id },
  ];
  const save = (value: unknown) =>
    app.request("/api/components/help/vllm", {
      method: "PUT",
      body: JSON.stringify(value),
      headers: { "content-type": "application/json" },
    });
  assert.equal((await save({ ...settings, pins })).status, 200);
  const chosen = await check(a);
  await run({ action: "download", ...chosen });
  assert.equal(
    (await save({ ...settings, pins, policy: "exact" })).status,
    200,
  );
  await assert.rejects(run({ action: "activate", ...chosen }), /Refresh/);
  assert.equal(
    (
      await save({
        ...settings,
        pins: [{ ...pins[0], edition: "0".repeat(64) }],
      })
    ).status,
    200,
  );
  const unresolved = await run({ action: "check", target });
  assert.equal(unresolved.check?.reason, "unavailable-pin");
  assert.equal(unresolved.context.edition, null);
  assert.equal((await save({ ...settings, enabled: false })).status, 200);
  assert.equal((await help.inspect(target)).context.reason, "disabled");
  await assert.rejects(run({ action: "check", target }), /disabled/);
  assert.equal((await save(settings)).status, 200);
  const update = await check(b);
  await help.change({ action: "disable", target });
  await assert.rejects(run({ action: "download", ...update }), /disabled/);
  await help.change({ action: "enable", target });
  await assert.rejects(run({ action: "download", ...update }), /Refresh/);
  assert.ok(!existsSync(join(root, "editions", b.id)));
  await assert.rejects(
    help.change({ target, action: "select", edition: a.id }),
    /checked edition/,
  );
  for (const origin of [
    "https://user:password@example.invalid/path",
    "ext::command",
    "-oProxyCommand=x",
    "https://example.invalid/?token=abc",
  ]) {
    assert.equal(
      HelpSourcesSchema.safeParse({ vllm: { ...settings, origin } }).success,
      false,
    );
  }
  assert.equal(
    (
      await save({
        ...settings,
        pins: [{ ...pins[0], distribution: "sglang" }],
      })
    ).status,
    400,
  );
  assert.equal(
    (await save({ ...settings, pins: [...pins, ...pins] })).status,
    400,
  );
});

test("a changed tag, rewritten mapping, offline origin and incorrect index identity preserve the last selection", async (t) => {
  const { target, upstream, git, publish, index, check, run, help } =
    await fixture(t);
  const a = publish(1);
  index(a);
  const original = await check(a);
  await run({ action: "download", ...original });
  await run({ action: "activate", ...original });
  const b = publish(2);
  index(a, b);
  const reviewed = await check(b);
  git("tag", "-f", "help/" + b.id, a.packageCommit);
  await assert.rejects(run({ action: "download", ...reviewed }), /tag moved/);
  await assert.rejects(run({ action: "check", target }), /moved component tag/);
  index(a, { ...b, packageCommit: a.packageCommit });
  await assert.rejects(
    run({ action: "check", target }),
    /previously checked tag moved/,
  );
  index({ ...b, id: "c".repeat(64) });
  await assert.rejects(run({ action: "check", target }), /Index entry/);
  renameSync(upstream, upstream + ".gone");
  await assert.rejects(run({ action: "download", ...reviewed }));
  assert.equal((await help.inspect(target)).context.edition, a.id);
});

test("data-only staging rejects links, scripts, unexpected paths, large files and tampering", async (t) => {
  const { base, target, publish, index, check, run, root, help } =
    await fixture(t);
  const marker = join(base, "never-run");
  const cases: [(path: string) => void, RegExp][] = [
    [
      (p) => symlinkSync("port.md", join(p, "args", "link.md")),
      /regular non-executable/,
    ],
    [
      (p) =>
        writeFileSync(
          join(p, "args", "script.md"),
          `#!/bin/sh\ntouch ${marker}\n`,
          { mode: 0o755 },
        ),
      /regular non-executable/,
    ],
    [
      (p) => writeFileSync(join(p, ".gitattributes"), "*.md filter=custom\n"),
      /Unexpected path/,
    ],
    [
      (p) =>
        writeFileSync(
          join(p, "args", "extra.md"),
          Buffer.alloc(4 * 1024 * 1024 + 1),
        ),
      /Oversized/,
    ],
    [(p) => writeFileSync(join(p, "args", "port.md"), "changed"), /mismatch/],
    [
      (p) =>
        writeFileSync(
          join(p, "manifest.json"),
          JSON.stringify({
            ...JSON.parse(readFileSync(join(p, "manifest.json"), "utf8")),
            reader: 2,
          }),
        ),
      /mismatch/,
    ],
  ];
  for (const [i, [patch, message]] of cases.entries()) {
    const bad = publish(i + 1, patch);
    index(bad);
    const request = await check(bad);
    await assert.rejects(run({ action: "download", ...request }), message);
    assert.equal(existsSync(join(root, "editions", bad.id)), false);
    assert.equal(existsSync(marker), false);
    assert.equal((await help.inspect(target)).context.edition, null);
    assert.equal(
      readdirSync(root).some((f) => f.startsWith(".component-stage-")),
      false,
    );
  }
});

test("an interrupted Git fetch leaves the active edition readable and the review reusable", async (t) => {
  const { root, target, publish, index, check, run, delivery } =
    await fixture(t);
  const first = publish(1);
  index(first);
  const initial = await check(first);
  await run({ action: "download", ...initial });
  await run({ action: "activate", ...initial });
  const second = publish(2);
  index(first, second);
  const request = await check(second);
  const controller = new AbortController();
  await assert.rejects(
    delivery.run(
      { action: "download", ...request },
      controller.signal,
      (message) => {
        if (message.startsWith("Fetching"))
          setImmediate(() => controller.abort());
      },
    ),
    /canceled/,
  );
  assert.equal(
    readdirSync(root).some((path) => path.startsWith(".component-stage-")),
    false,
  );
  assert.equal(existsSync(join(root, "editions", second.id)), false);
  const current = await delivery.status(target);
  assert.equal(current.context.edition, first.id);
  assert.equal(current.review, request.review);
  assert.equal(
    (await run({ action: "download", ...request })).downloaded,
    true,
  );
});

test("a damaged index cache is rebuilt from the configured origin", async (t) => {
  const { root, publish, index, check, git } = await fixture(t);
  const release = publish(1);
  git(
    "tag",
    "-fa",
    "help/" + release.id,
    "-m",
    "Annotated",
    release.packageCommit,
  );
  index(release);
  await check(release);
  const dir = join(root, "indexes");
  const cache = join(dir, readdirSync(dir)[0]!);
  writeFileSync(cache, "{");
  await check(release);
  assert.ok(JSON.parse(readFileSync(cache, "utf8")).index);
});

test("a launcher replacement during a transfer leaves no new edition or selection", async (t) => {
  const { metadata, publish, index, check, run, root } = await fixture(t);
  const a = publish(1);
  index(a);
  const request = await check(a);
  await assert.rejects(
    run({ action: "download", ...request }, (line) => {
      if (line.includes("Validating"))
        writeFileSync(metadata, "Name: vllm\nVersion: 2.0\n");
    }),
    /Refresh/,
  );
  assert.equal(existsSync(join(root, "editions", a.id)), false);
  assert.equal(existsSync(join(root, "selections")), false);
});

test("component jobs exclude competing writers, cancel through the registry, and allow a retry", async (t) => {
  const { target, publish, index, app, root, help } = await fixture(t);
  const a = publish(1);
  index(a);
  const operation = { action: "check" as const, target };
  const response = await post(app, "jobs", operation);
  const started = HelpJobSchema.parse(
    ((await response.json()) as { data: unknown }).data,
  );
  const active = getActiveJob("component", "vllm")!;
  assert.ok(active);
  assert.equal((await post(app, "jobs", operation)).status, 409);
  await assert.rejects(
    help.change({ action: "disable", target }),
    /already running/,
  );
  assert.throws(
    () => saveHelpSettings("vllm", helpSettings("vllm")),
    /already running/,
  );
  assert.equal(
    (await post(app, "jobs/" + started.id + "/cancel", {})).status,
    200,
  );
  await active.completion;
  const result = await app.request("/api/components/help/jobs/" + started.id);
  assert.equal(
    HelpJobSchema.parse(((await result.json()) as { data: unknown }).data)
      .status,
    "canceled",
  );
  assert.equal(
    readdirSync(root).some((f) => f.startsWith(".component-stage-")),
    false,
  );
  assert.equal((await job(app, operation)).check?.release?.id, a.id);
});
