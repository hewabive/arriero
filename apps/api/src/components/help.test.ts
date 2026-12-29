import {
  HelpSourceSchema,
  HelpComparisonSchema,
  helpComponent,
  HelpRepositorySchema,
  HelpSeriesSchema,
  HelpInstallationSchema,
  HelpCopySchema,
  HelpJobSchema,
  HelpStatusSchema,
  HelpSourcesSchema,
  type HelpOperation,
  type HelpReview,
  type HelpTarget,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { payloadDigest } from "../engine-help/editions.js";
import { createPathCatalogEntry } from "../path-catalog/repository.js";
import { getArgumentCatalogAsync } from "../arguments/catalog.js";
import {
  captureBuildSource,
  publishBuildIdentity,
  identifyInstallation,
} from "../engine-installation/identity.js";
import { runGitSync } from "../git/process.js";
import { registerErrorHandler } from "../http-errors.js";
import { getActiveJob } from "../jobs/registry.js";
import { registerArgumentRoutes } from "../routes/arguments.routes.js";
import { registerComponentRoutes } from "../routes/components.routes.js";
import { edition, install, stage } from "../test/help-editions.js";
import { HelpDelivery, reconcileComponents } from "./help.js";
import { helpSettings, saveHelpSettings } from "./repository.js";

type Release = NonNullable<HelpReview["release"]>;

async function fixture(t: TestContext, version = "1.0", installed = version) {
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
    installed,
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
  function publish(
    revision: number,
    patch?: (dir: string) => void,
    text?: string,
  ) {
    const { id, manifest, directory } = stage(
      base,
      version,
      revision,
      text ?? "Исправление " + revision,
    );
    rmSync(join(upstream, "index.json"), { force: true });
    rmSync(join(upstream, "series.json"), { force: true });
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
  await getActiveJob("component", helpComponent(operation.target.kind))
    ?.completion;
  const result = await app.request("/api/components/help/jobs/" + started.id);
  const finished = HelpJobSchema.parse(
    ((await result.json()) as { data: unknown }).data,
  );
  assert.equal(finished.status, "succeeded", finished.error ?? "");
  return finished.result!;
}

test("install verifies the checked release and only replaces the selection after a successful download", async (t) => {
  const { app, help, publish, index, check, run, git, target } =
    await fixture(t);
  const first = publish(1);
  index(first);
  const install = { action: "install" as const, ...(await check(first)) };
  const active = await job(app, install);
  assert.equal(active.context.edition, first.id);
  assert.equal(active.previous, null);
  assert.equal(active.downloaded, true);
  await assert.rejects(run(install), /Refresh/);
  const second = publish(2);
  index(first, second);
  const update = { action: "install" as const, ...(await check(second)) };
  git("tag", "-f", "help/" + second.id, first.packageCommit);
  await assert.rejects(run(update), /moved/);
  assert.equal((await help.inspect(target)).context.edition, first.id);
  git("tag", "-f", "help/" + second.id, second.packageCommit);
  const cancel = new AbortController();
  const delivery = new HelpDelivery(help);
  await assert.rejects(
    delivery.run(update, cancel.signal, (line) => {
      if (line === "Edition available locally") cancel.abort();
    }),
    /abort/i,
  );
  assert.equal((await help.inspect(target)).context.edition, first.id);
  const next = await job(app, update);
  assert.equal(next.context.edition, second.id);
  assert.equal(next.previous, first.id);
  assert.equal(
    (await help.change({ action: "rollback", target })).edition,
    first.id,
  );
});

test("a vLLM CPU base edition follows review, activation, package pins, policy and rollback", async (t) => {
  const version = "1.2.3+cpu";
  const { target, app, publish, index, service, help } = await fixture(
    t,
    "1.2.3",
    version,
  );
  const first = publish(1);
  index(first);
  const checked = await job(app, { action: "check", target });
  assert.equal(checked.check?.reason, "cpu-base");
  const request = { target, review: checked.review!, edition: first.id };
  await assert.rejects(
    service().delivery.run(
      { action: "install", ...request },
      new AbortController().signal,
      () => {},
    ),
    /separate activation/,
  );
  const downloaded = await job(app, { action: "download", ...request });
  assert.equal(downloaded.context.edition, null);
  const active = await job(app, { action: "activate", ...request });
  assert.equal(active.context.reason, "cpu-base");
  assert.equal(active.context.version, "1.2.3");
  assert.equal(
    (await service().delivery.status(target)).context.edition,
    first.id,
  );
  const settings = helpSettings("vllm");
  const next = publish(2);
  index(first, next);
  const pin = { distribution: "vllm" as const, version, edition: first.id };
  saveHelpSettings("vllm", { ...settings, pins: [pin] });
  assert.equal(
    (await job(app, { action: "check", target })).check?.release?.id,
    first.id,
  );
  saveHelpSettings("vllm", {
    ...settings,
    pins: [{ ...pin, version: "1.2.3" }],
  });
  const update = await job(app, { action: "check", target });
  assert.equal(update.check?.release?.id, next.id);
  const change = { target, review: update.review!, edition: next.id };
  await job(app, { action: "download", ...change });
  await job(app, { action: "activate", ...change });
  saveHelpSettings("vllm", { ...settings, policy: "exact" });
  const strict = await job(app, { action: "check", target });
  assert.equal(strict.check?.release, null);
  assert.equal(strict.context.edition, null);
  assert.equal(
    (await help.reference("vllm", next.id, target)).engineeringHelp?.reason,
    "incompatible",
  );
  await assert.rejects(
    help.change({ action: "rollback", target }),
    /Incompatible/,
  );
  saveHelpSettings("vllm", settings);
  assert.equal((await help.inspect(target)).context.edition, next.id);
  const rolled = await service().help.change({ action: "rollback", target });
  assert.equal(rolled.edition, first.id);
  assert.equal(rolled.reason, "cpu-base");
});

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

test("an operator sees the target, pending revision and last job and can remove only unused local editions", async (t) => {
  const { app, root, target, publish, index, help } = await fixture(t);
  const base = "/api/components/help/vllm";
  async function get(path: string) {
    const response = await app.request(base + path);
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: unknown }).data;
  }
  const installations = async () =>
    HelpInstallationSchema.array().parse(await get("/installations"));
  const current = async () =>
    (await installations()).find((row) => row.refId === target.refId)!;
  const copies = async () =>
    HelpCopySchema.array().parse(await get("/editions"));
  const remove = (id: string) =>
    app.request(base + "/editions/" + id, { method: "DELETE" });
  const one = publish(1);
  index(one);
  const initial = await current();
  assert.equal(initial.identity?.version, "1.0");
  assert.deepEqual(initial.status?.context.target, target);
  const check = await job(app, { action: "check", target });
  const op = { target, edition: one.id, review: check.review! };
  assert.equal((await current()).status?.check?.release?.id, one.id);
  await job(app, { ...op, action: "download" });
  assert.deepEqual((await copies())[0]?.protectedBy, []);
  await job(app, { ...op, action: "activate" });
  assert.equal(
    HelpJobSchema.parse(await get("/latest")).operation.action,
    "activate",
  );
  assert.equal((await current()).lastCheckedAt, check.check?.checkedAt);
  assert.equal((await current()).status?.check, null);
  assert.deepEqual((await copies())[0]?.protectedBy, ["active"]);
  assert.equal((await remove(one.id)).status, 409);
  await assert.rejects(
    help.change({ target, action: "disable", expected: initial.expected! }),
    /Refresh/,
  );
  const two = publish(2);
  index(one, two);
  const second = await job(app, { action: "check", target });
  const updated = { target, edition: two.id, review: second.review! };
  await job(app, { ...updated, action: "download" });
  await job(app, { ...updated, action: "activate" });
  assert.equal((await current()).status?.previous, one.id);
  assert.equal((await remove(one.id)).status, 409);
  const three = publish(3);
  index(one, two, three);
  const latest = await job(app, { action: "check", target });
  const pending = { target, edition: three.id, review: latest.review! };
  await job(app, { ...pending, action: "download" });
  assert.equal((await copies()).length, 3);
  const settings = helpSettings("vllm");
  saveHelpSettings("vllm", {
    ...settings,
    pins: [{ distribution: "vllm", version: "1.0", edition: three.id }],
  });
  assert.equal((await remove(three.id)).status, 409);
  saveHelpSettings("vllm", settings);
  const broken = join(root, "selections", "0".repeat(64) + ".json");
  writeFileSync(broken, "{");
  assert.equal((await remove(three.id)).status, 409);
  rmSync(broken);
  assert.equal((await remove(three.id)).status, 200);
  assert.equal((await remove(three.id)).status, 410);
  assert.equal((await remove("bad-id")).status, 400);
  assert.equal((await copies()).length, 2);
  assert.equal((await current()).status?.downloaded, false);
  assert.equal((await current()).status?.context.edition, two.id);
  await assert.rejects(help.reference("vllm", three.id, target), /Refresh/);
  await help.change({
    target,
    action: "rollback",
    expected: (await current()).expected!,
  });
  assert.equal((await current()).status?.context.edition, one.id);
});

test("source revisions guard edits across tabs and component disablement suspends lookups", async (t) => {
  const { app, target, publish, index, check, run } = await fixture(t);
  const base = "/api/components/help";
  const a = publish(1);
  index(a);
  await run({ action: "download", ...(await check(a)) });
  const response = await app.request(base);
  const sources = HelpSourceSchema.array().parse(
    ((await response.json()) as { data: unknown }).data,
  );
  const source = sources.find((s) => s.component === "vllm")!;
  const update = (enabled: boolean) =>
    app.request(base + "/vllm", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": JSON.stringify(source.revision),
      },
      body: JSON.stringify({ ...source.settings, enabled }),
    });
  assert.equal((await update(false)).status, 200);
  assert.equal((await update(true)).status, 412);
  const editions = await app.request(base + "/vllm/editions");
  assert.deepEqual(await editions.json(), { data: [] });
  const listed = await app.request(base + "/vllm/installations");
  const entries = HelpInstallationSchema.array().parse(
    ((await listed.json()) as { data: unknown }).data,
  );
  assert.equal(
    entries.find((row) => row.refId === target.refId)?.identity,
    null,
  );
  assert.equal((await app.request(base + "/bogus/installations")).status, 400);
  saveHelpSettings("vllm", source.settings);
  assert.equal((await run({ action: "check", target })).downloaded, true);
});

test("local selection uses a fresh installation preview after the origin is detached", async (t) => {
  const { target, delivery, app, publish, index, check, run } =
    await fixture(t);
  const release = publish(1);
  index(release);
  await run({ action: "download", ...(await check(release)) });
  const preview = async () =>
    (await delivery.installations("vllm")).find(
      (item) => item.refId === target.refId,
    )!;
  const before = await preview();
  saveHelpSettings("vllm", { ...helpSettings("vllm"), origin: null });
  const select = (expected: string) =>
    app.request("/api/engine-args/selection", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "select",
        target,
        expected,
        edition: release.id,
      }),
    });
  assert.equal((await select(before.expected!)).status, 410);
  const valid = await preview();
  assert.equal((await select(valid.expected!)).status, 200);
  assert.equal((await preview()).status?.context.edition, release.id);
  assert.equal((await select(valid.expected!)).status, 410);
  saveHelpSettings("vllm", { ...helpSettings("vllm"), enabled: false });
  const refs = await app.request("/api/engine-args/references");
  const data = (await refs.json()) as {
    data: Array<{ engineId: string; total: number | null }>;
  };
  assert.equal(
    data.data.find((entry) => entry.engineId === "vllm")?.total,
    null,
  );
});

function series(id: string, locale: string) {
  return HelpSeriesSchema.parse({
    schema: 1,
    protocol: 1,
    id,
    component: "vllm",
    locale,
    publisher: id.split("/")[0],
    title: "vLLM reference",
  });
}

test("a check compares revisions only within one reviewed series, with independent pins and offline rollback", async (t) => {
  const {
    base,
    upstream,
    index,
    publish,
    git,
    app,
    run,
    target,
    service,
    help,
  } = await fixture(t);
  const ru = series("test/ru", "ru");
  const en = series("test/en", "en");
  const describe = (descriptor: unknown) => {
    writeFileSync(join(upstream, "series.json"), JSON.stringify(descriptor));
    git("add", "series.json");
    git("commit", "-qm", "Describe publication");
  };
  const a = publish(1);
  index(a);
  describe(ru);
  const first = join(base, "russian");
  cpSync(upstream, first, { recursive: true });
  const b = publish(1, undefined, "Server port");
  index(b);
  describe(en);
  const inspect = async (path: string) => {
    const origin = pathToFileURL(path).href;
    const response = await post(app, "vllm/inspect", { origin });
    assert.equal(response.status, 200);
    return HelpRepositorySchema.parse(
      ((await response.json()) as { data: unknown }).data,
    );
  };
  const russian = await inspect(first);
  const english = await inspect(upstream);
  assert.deepEqual(russian.series, ru);
  const settings = saveHelpSettings("vllm", {
    ...helpSettings("vllm"),
    origin: russian.origin,
    repositories: [russian, english],
  });
  const checked = await run({ action: "check", target });
  assert.equal(checked.check?.release?.id, a.id);
  const original = { target, review: checked.review!, edition: a.id };
  await run({ ...original, action: "download" });
  await run({ ...original, action: "activate" });
  const pin = {
    distribution: "vllm" as const,
    version: "1.0",
    edition: a.id,
    source: ru.id,
  };
  const paused = saveHelpSettings("vllm", {
    ...settings,
    repositories: [russian, { ...english, enabled: false }],
    pins: [pin],
  });
  assert.throws(
    () => saveHelpSettings("vllm", { ...paused, origin: english.origin }),
    /enabled/,
  );
  await assert.rejects(
    run({ action: "check", target, source: en.id }),
    /configured/,
  );
  assert.equal(
    (await run({ action: "check", target })).check?.release?.id,
    a.id,
  );
  const pinned = saveHelpSettings("vllm", { ...settings, pins: [pin] });
  await assert.rejects(
    run({ action: "check", target, source: "unknown" }),
    /configured/,
  );
  const next = await run({ action: "check", target, source: en.id });
  assert.deepEqual(next.check?.repository, english);
  assert.equal(next.check?.release?.id, b.id);
  const operation = { target, review: next.review!, edition: b.id };
  await run({ ...operation, action: "download" });
  assert.equal((await help.inspect(target)).context.edition, a.id);
  const cat = await help.reference("vllm", b.id, target);
  assert.equal(cat.engineeringHelp?.series?.locale, "en");
  assert.equal(cat.options[0]?.doc.summary, "Server port");
  assert.notEqual(cat.options[0]?.helpRu, "Server port");
  assert.equal(helpSettings("vllm").origin, russian.origin);
  const mirror = join(base, "mirror");
  cpSync(first, mirror, { recursive: true });
  const mirrored = await inspect(mirror);
  const updated = saveHelpSettings("vllm", {
    ...pinned,
    origin: mirrored.origin,
    repositories: [mirrored, english],
  });
  await assert.rejects(run({ ...operation, action: "activate" }), /Refresh/);
  assert.equal(
    (await run({ action: "check", target })).check?.release?.id,
    a.id,
  );
  const fresh = await run({ action: "check", target, source: en.id });
  renameSync(upstream, upstream + ".disabled");
  const switched = await run({
    ...operation,
    review: fresh.review!,
    action: "activate",
  });
  assert.equal(switched.context.series?.locale, "en");
  assert.equal(switched.previous, a.id);
  saveHelpSettings("vllm", {
    ...updated,
    repositories: [],
    origin: null,
    pins: [pin, { ...pin, edition: b.id, source: en.id }],
  });
  const restart = service().help;
  const copies = restart.copies("vllm");
  assert.equal(
    copies.find((c) => c.id === b.id)?.repository?.series?.locale,
    "en",
  );
  assert.equal(copies.filter((c) => c.protectedBy.includes("pin")).length, 2);
  assert.equal(
    (await restart.change({ target, action: "rollback" })).edition,
    a.id,
  );
  assert.equal(
    (await restart.change({ target, action: "rollback" })).edition,
    b.id,
  );
  assert.equal(
    restart.article("vllm", a.id, target, "--port").summary,
    "Исправление 1",
  );
});

test("series inspection rejects unsupported protocols, engine and language changes without modifying the selection", async (t) => {
  const { upstream, git, app, publish, index, run, check, target, help } =
    await fixture(t);
  const release = publish(1);
  index(release);
  const origin = pathToFileURL(upstream).href;
  const inspect = () => post(app, "vllm/inspect", { origin });
  const legacy = await inspect();
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), { data: { origin, series: null } });
  const op = await check(release);
  await run({ ...op, action: "download" });
  await run({ ...op, action: "activate" });
  const descriptor = series("publisher/docs", "ru");
  const repo = { origin, series: descriptor };
  saveHelpSettings("vllm", { ...helpSettings("vllm"), repositories: [repo] });
  await assert.rejects(run({ action: "check", target }), /descriptor changed/);
  for (const changed of [
    { protocol: 2 },
    { schema: 2 },
    { locale: "wrong_locale" },
    { component: "llama.cpp" },
    { id: "../bad" },
  ]) {
    writeFileSync(
      join(upstream, "series.json"),
      JSON.stringify({ ...descriptor, ...changed }),
    );
    git("add", "series.json");
    git("commit", "-qm", "Invalid series");
    assert.equal((await inspect()).status, 400);
    await assert.rejects(run({ action: "check", target }), /protocol|engine/);
  }
  writeFileSync(
    join(upstream, "series.json"),
    JSON.stringify({ ...descriptor, locale: "en" }),
  );
  git("commit", "-qam", "Changed language");
  assert.equal((await inspect()).status, 200);
  await assert.rejects(run({ action: "check", target }), /descriptor changed/);
  assert.equal((await help.inspect(target)).context.edition, release.id);
  const settings = helpSettings("vllm");
  assert.equal(
    HelpSourcesSchema.safeParse({
      vllm: {
        ...settings,
        repositories: [repo, { ...repo, origin: "https://example.org/other" }],
      },
    }).success,
    false,
  );
  assert.equal(
    HelpSourcesSchema.safeParse({
      vllm: { ...settings, origin: "https://example.org/other" },
    }).success,
    false,
  );
  assert.equal(
    HelpSourcesSchema.safeParse({ sglang: settings }).success,
    false,
  );
  assert.equal(
    HelpSeriesSchema.safeParse({ ...descriptor, locale: "pt-BR" }).success,
    true,
  );
});

async function llamaFixture(t: TestContext, tagged: boolean) {
  const setup = await fixture(t);
  const { git, index, base, upstream } = setup;
  const saved = helpSettings("llama.cpp");
  t.after(() => saveHelpSettings("llama.cpp", saved));
  saveHelpSettings("llama.cpp", {
    ...saved,
    origin: pathToFileURL(upstream).href,
  });
  const path = join(base, "llama-server");
  const cli = join(base, "help.txt");
  writeFileSync(cli, "--port PORT    server port\n");
  writeFileSync(
    path,
    `#!/bin/sh
if [ "$1" = "--help" ]; then cat "${cli}"; else echo 'version: 12 (bbbbbbbbb)'; fi
`,
    {
      mode: 0o755,
    },
  );
  const entry = createPathCatalogEntry({
    kind: "binary",
    engineKind: "llama-server",
    path,
    name: "Build " + base.split("/").at(-1),
  });
  const fingerprint = (await identifyInstallation("llama-server", path))
    .fingerprint!;
  const target: HelpTarget = {
    kind: "llama-server",
    refId: entry.id,
    fingerprint,
  };
  const source = Buffer.from(
    "<!-- HELP_START -->\n| `--port PORT` | server port |\n<!-- HELP_END -->\n",
  );
  const article = Buffer.from(
    "---\nschema: 1\nprimaryName: --port\nrelated: []\n---\n# --port\n\nPort\n",
  );
  const files = new Map([
    ["source/server-help.generated.md", source],
    ["args/port.md", article],
  ]);
  for (const name of ["args", "source"]) mkdirSync(join(upstream, name));
  for (const [name, bytes] of files) writeFileSync(join(upstream, name), bytes);
  const item = edition({
    component: "llama.cpp",
    distribution: "llama.cpp",
    entrypoint: "llama-server",
    target: { version: "b10", commit: "a".repeat(40) },
    sourceHash: createHash("sha256").update(source).digest("hex"),
    payloadDigest: payloadDigest(files),
  });
  writeFileSync(join(upstream, "manifest.json"), JSON.stringify(item.manifest));
  git("add", "-A");
  git("commit", "-qm", "Release");
  git("tag", "help/" + item.id);
  index({ ...item, packageCommit: git("rev-parse", "HEAD") });
  if (tagged) {
    const repo = join(base, "engine");
    mkdirSync(join(repo, "tools/server"), { recursive: true });
    mkdirSync(join(repo, "common"));
    writeFileSync(join(repo, "tools/server/README.md"), source);
    writeFileSync(join(repo, "common/arg.cpp"), '{"--port"}');
    runGitSync(repo, ["init", "--template="]);
    runGitSync(repo, ["add", "."]);
    runGitSync(repo, [
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "build",
    ]);
    runGitSync(repo, ["-c", "tag.gpgsign=false", "tag", "b12"]);
    const before = await captureBuildSource(repo);
    assert.ok(before);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "bbbbbbbbb",
        before.commit.slice(0, 9),
      ),
    );
    await publishBuildIdentity(path, repo, before);
    rmSync(repo, { recursive: true });
    target.fingerprint = (
      await identifyInstallation("llama-server", path)
    ).fingerprint!;
  } else {
    const external = await identifyInstallation("llama-server", path);
    writeFileSync(
      join(base, ".llama-server.arriero-build.json"),
      JSON.stringify({
        ...external,
        evidence: "build",
        commit: "b".repeat(40),
        dirty: false,
        baseRelease: { tag: "b10", commit: "a".repeat(40), distance: 2 },
      }),
    );
  }
  return {
    ...setup,
    item,
    path,
    cli,
    target: { ...target, kind: "llama-server" as const },
    saved,
  };
}

test("a base release remains standalone without build help evidence", async (t) => {
  const { item, target, run, delivery, upstream, help, saved } =
    await llamaFixture(t, false);
  const checked = await run({ action: "check", target });
  assert.equal(checked.check?.reason, "base");
  const request = { target, review: checked.review!, edition: item.id };
  const downloaded = await run({ action: "download", ...request });
  assert.equal(downloaded.downloaded, true);
  assert.equal(downloaded.context.edition, null);
  rmSync(upstream, { recursive: true });
  assert.equal((await delivery.status(target)).check?.reason, "base");
  await assert.rejects(run({ action: "activate", ...request }), /standalone/);
  const reference = await help.reference("llama.cpp", item.id, null);
  assert.equal(reference.engineeringHelp?.reason, "manual");
  saveHelpSettings("llama.cpp", { ...saved, origin: null });
  await assert.rejects(
    help.change({ action: "select", target, edition: item.id }),
    /Incompatible/,
  );
  assert.equal((await help.inspect(target)).context.edition, null);
});

test("local reuse requires a reviewed comparison and survives a missing checkout and restart", async (t) => {
  const {
    item,
    target,
    app,
    run,
    help,
    service,
    upstream,
    path,
    cli,
    delivery,
  } = await llamaFixture(t, true);
  const checked = await run({ action: "check", target });
  assert.equal(checked.check?.reason, "earlier");
  const input = { target, review: checked.review!, edition: item.id };
  await assert.rejects(run({ action: "install", ...input }), /standalone/);
  await run({ action: "download", ...input });
  await assert.rejects(run({ action: "activate", ...input }), /standalone/);
  rmSync(upstream, { recursive: true });
  const request = { ...input, expected: (await help.inspect(target)).expected };
  const postComparison = async () => {
    const response = await post(app, "compare", request);
    assert.equal(response.status, 200);
    return HelpComparisonSchema.parse(
      ((await response.json()) as { data: unknown }).data,
    );
  };
  const match = await postComparison();
  assert.equal(match.source, "build");
  assert.equal(match.coverage, "incompatible");
  assert.equal(match.sameBlock, true);
  assert.equal(match.evidence?.missingRows, 0);
  assert.equal(match.cli?.matched, 1);
  assert.ok(match.approval);
  assert.equal((await help.inspect(target)).context.edition, null);
  assert.equal(
    (await delivery.compare({ ...request, review: null })).approval,
    null,
  );
  assert.equal(
    (await post(app, "compare", { ...request, review: "a".repeat(64) })).status,
    410,
  );
  const reuse = {
    ...request,
    action: "reuse" as const,
    approval: match.approval,
  };
  await assert.rejects(run({ ...reuse, approval: "0".repeat(64) }), /changed/);
  writeFileSync(cli, "--port PORT   server port\n--added FLAG   new option\n");
  const changed = await postComparison();
  assert.deepEqual(changed.cli?.added, ["--added"]);
  assert.equal(changed.approval, null);
  assert.notEqual(changed.cli?.catalogHash, match.cli?.catalogHash);
  await assert.rejects(run(reuse), /changed/);
  writeFileSync(cli, "");
  assert.equal((await postComparison()).cli, null);
  writeFileSync(cli, "--port PORT    server port\n");
  const used = await job(app, reuse);
  assert.equal(used.context.reason, "observed");
  assert.equal(used.context.version, "b10");
  await assert.rejects(run(reuse), /changed/);
  const fresh = service().help;
  assert.equal((await fresh.inspect(target)).context.reason, "observed");
  assert.equal(
    (await fresh.reference("llama.cpp", item.id, target)).engineeringHelp
      ?.reason,
    "observed",
  );
  const catalog = await getArgumentCatalogAsync(path);
  const installed = await fresh.forInstallation(
    catalog,
    target.kind,
    target.refId,
  );
  assert.equal(
    installed.options.find((o) => o.primaryName === "--port")?.doc.exists,
    true,
  );
  assert.equal(
    (
      await fresh.forInstallation(
        { ...catalog, source: { ...catalog.source, kind: "fallback" } },
        target.kind,
        target.refId,
      )
    ).engineeringHelp?.edition,
    null,
  );
  const settings = helpSettings("llama.cpp");
  saveHelpSettings("llama.cpp", { ...settings, policy: "exact" });
  assert.equal((await fresh.inspect(target)).context.edition, null);
  saveHelpSettings("llama.cpp", {
    ...settings,
    pins: [
      { distribution: "llama.cpp", version: "b12", edition: "c".repeat(64) },
    ],
  });
  assert.equal((await fresh.inspect(target)).context.edition, null);
  saveHelpSettings("llama.cpp", settings);
  await fresh.change({ action: "disable", target });
  assert.equal((await fresh.inspect(target)).context.reason, "disabled");
  assert.equal((await post(app, "compare", request)).status, 410);
  await fresh.change({ action: "enable", target });
  assert.equal((await fresh.inspect(target)).context.reason, "observed");
  writeFileSync(cli, "--port PORT    different default\n");
  await getArgumentCatalogAsync(path, { refresh: true });
  assert.equal((await fresh.inspect(target)).context.edition, null);
  writeFileSync(join(path, "..", "libllama.so"), "replacement");
  await assert.rejects(fresh.inspect(target), /changed/);
});

test("offline comparison respects exact policy, pins and disabled components", async (t) => {
  const { target, run, item, delivery, help, saved, app } = await llamaFixture(
    t,
    true,
  );
  const check = await run({ action: "check", target });
  await run({
    action: "download",
    target,
    review: check.review!,
    edition: item.id,
  });
  const input = async () => ({
    target,
    edition: item.id,
    review: null,
    expected: (await help.inspect(target)).expected,
  });
  saveHelpSettings("llama.cpp", { ...saved, origin: null, policy: "exact" });
  assert.equal((await delivery.compare(await input())).approval, null);
  saveHelpSettings("llama.cpp", {
    ...saved,
    origin: null,
    pins: [
      { distribution: "llama.cpp", version: "b12", edition: "c".repeat(64) },
    ],
  });
  assert.equal((await delivery.compare(await input())).approval, null);
  saveHelpSettings("llama.cpp", { ...saved, origin: null, enabled: false });
  assert.equal((await post(app, "compare", await input())).status, 410);
  saveHelpSettings("llama.cpp", { ...saved, origin: null });
  const request = await input();
  const match = await delivery.compare(request);
  assert.ok(match.approval);
  const result = await run({
    ...request,
    action: "reuse",
    approval: match.approval,
  });
  assert.equal(result.context.reason, "observed");
});
