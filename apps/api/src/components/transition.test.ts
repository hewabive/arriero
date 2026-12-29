import {
  HelpTransitionSchema,
  type HelpRepositorySpec,
  type HelpTransitionCheck,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { bundledEdition } from "../engine-help/editions.js";
import { HelpRepository } from "../engine-help/repository.js";
import { runGitSync } from "../git/process.js";
import { registerComponentRoutes } from "../routes/components.routes.js";
import { edition, install, vllmBundle } from "../test/help-editions.js";
import { HelpDelivery } from "./help.js";
import { helpSettings, saveHelpSettings } from "./repository.js";

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "help-transition-"));
  const initial = helpSettings("vllm");
  t.after(() => {
    saveHelpSettings("vllm", initial);
    rmSync(base, { recursive: true, force: true });
  });
  const { content, tree, directory } = vllmBundle(base);
  const bundled = bundledEdition("vllm", content)!;
  const published = edition({
    ...bundled.manifest,
    extractorRevision: "publisher-1",
  });
  const repository: HelpRepositorySpec = {
    origin: pathToFileURL(directory).href,
    series: {
      schema: 1,
      protocol: 1,
      component: "vllm",
      id: "test/ru",
      locale: "ru",
      publisher: "Test",
      title: "Engineering help",
    },
  };
  const git = (...args: string[]) =>
    runGitSync(directory, [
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
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "Fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--initial-branch=main", "--template=");
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify(published.manifest),
  );
  const packageCommit = commit();
  const release = { ...published, packageCommit };
  git("tag", "help/" + published.id, packageCommit);
  const index = (releases: (typeof release)[]) => {
    writeFileSync(
      join(directory, "index.json"),
      JSON.stringify({ schema: 1, releases }),
    );
    return commit();
  };
  writeFileSync(
    join(directory, "series.json"),
    JSON.stringify(repository.series),
  );
  index([release]);
  const settings = saveHelpSettings("vllm", {
    ...initial,
    origin: repository.origin,
    repositories: [repository],
  });
  const runtime = join(base, "runtime");
  const help = new HelpRepository(runtime, content);
  const app = new Hono();
  const delivery = new HelpDelivery(help);
  registerComponentRoutes(app, delivery);
  const { refId, bin } = install(
    join(base, "env-" + base.split("/").at(-1)),
    "0.31.0",
  );
  const path = "/api/components/help/vllm/transition";
  const preview = async (body?: HelpTransitionCheck, status = 200) => {
    const response = await app.request(
      path,
      body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    const json = (await response.json()) as { data: unknown };
    assert.equal(response.status, status, JSON.stringify(json).slice(0, 240));
    return status === 200 ? HelpTransitionSchema.parse(json.data) : null;
  };
  return {
    base,
    help,
    delivery,
    settings,
    refId,
    bin,
    tree,
    runtime,
    preview,
    directory,
    bundled,
    release,
    git,
    index,
    commit,
  };
}

test("a transition preview verifies the tag in isolation and keeps an independent rollback after activation", async (t) => {
  const f = fixture(t);
  const local = (await f.preview())!;
  assert.equal(local.equivalent.status, "unchecked");
  const row = local.installations.find((row) => row.refId === f.refId)!;
  assert.equal(row.selected, null);
  assert.equal(row.current, f.bundled.id);
  assert.equal(row.reason, "exact");
  const check = { revision: local.revision, bundled: f.bundled.id };
  const remote = (await f.preview(check))!;
  assert.deepEqual(remote.equivalent, { status: "remote", release: f.release });
  assert.deepEqual(remote.installations, local.installations);
  assert.ok(!existsSync(f.runtime));
  assert.deepEqual(helpSettings("vllm"), f.settings);
  const target = (await f.delivery.installations("vllm")).find(
    (r) => r.refId === f.refId,
  )!.status!.context.target!;
  const signal = new AbortController().signal;
  const reviewed = await f.delivery.run(
    { action: "check", target },
    signal,
    () => {},
  );
  const request = { target, review: reviewed.review!, edition: f.release.id };
  await f.delivery.run({ action: "download", ...request }, signal, () => {});
  assert.deepEqual((await f.preview())!.equivalent, {
    status: "local",
    release: f.release,
  });
  assert.equal((await f.delivery.status(target)).review, request.review);
  await f.delivery.run({ action: "activate", ...request }, signal, () => {});
  const active = (await f.preview())!;
  const current = active.installations.find((r) => r.refId === f.refId)!;
  assert.equal(current.current, f.release.id);
  assert.equal(current.selected, f.release.id);
  assert.equal(current.previous, f.bundled.id);
  assert.deepEqual(
    active.references.find((r) => r.id === f.bundled.id),
    { id: f.bundled.id, uses: ["previous"], availability: "bundled" },
  );
  assert.equal(
    active.references.find((r) => r.id === f.release.id)?.availability,
    "local",
  );
  const root = join(f.runtime, "vllm");
  const bindings = join(root, "bindings");
  const file = join(bindings, readdirSync(bindings)[0]!);
  const saved = readFileSync(file);
  writeFileSync(file, JSON.stringify("f".repeat(40)));
  assert.equal((await f.preview())!.equivalent.status, "unverified");
  await f.preview(check, 400);
  writeFileSync(file, saved);
  writeFileSync(
    join(root, "editions", f.release.id, "args/dtype.md"),
    "tampered",
  );
  const bad = (await f.preview())!;
  assert.equal(
    bad.references.find((r) => r.id === f.release.id)?.availability,
    "invalid",
  );
  assert.equal(
    bad.installations.find((r) => r.refId === f.refId)?.reason,
    "invalid",
  );
  assert.equal((await f.preview(check))!.equivalent.status, "unverified");
});

test("an index claim alone never substitutes a changed, ambiguous or damaged package", async (t) => {
  const f = fixture(t);
  const check = {
    revision: (await f.preview())!.revision,
    bundled: f.bundled.id,
  };
  const other = (changes: Parameters<typeof edition>[0]) => ({
    ...edition({ ...f.release.manifest, ...changes }),
    packageCommit: f.release.packageCommit,
  });
  f.index([
    other({ revision: 2 }),
    other({ reader: 2 }),
    other({ target: { version: "0.32.0" } }),
    other({ sourceHash: "b".repeat(64) }),
    other({ payloadDigest: "c".repeat(64) }),
    other({ compatible: [{ version: "0.32.0" }] }),
  ]);
  assert.equal((await f.preview(check))!.equivalent.status, "not-found");
  f.index([f.release, other({ extractorRevision: "alternate" })]);
  assert.equal((await f.preview(check))!.equivalent.status, "ambiguous");
  f.index([f.release]);
  f.git("tag", "-f", "help/" + f.release.id, "HEAD");
  await f.preview(check, 400);
  f.git("checkout", "--detach", f.release.packageCommit);
  writeFileSync(join(f.directory, "args/dtype.md"), "corrupt");
  const hash = f.commit();
  f.git("tag", "-f", "help/" + f.release.id, hash);
  f.git("checkout", "main");
  f.index([{ ...f.release, packageCommit: hash }]);
  await f.preview(check, 400);
  writeFileSync(
    join(f.directory, "series.json"),
    JSON.stringify({ ...f.settings.repositories![0]!.series, locale: "en" }),
  );
  f.commit();
  await f.preview(check, 400);
  assert.ok(!existsSync(f.runtime));
});

test("a paused source or missing launcher preserves selection and pin risks without adopting another collection", async (t) => {
  const f = fixture(t);
  const first = (await f.preview())!;
  const check = { revision: first.revision, bundled: f.bundled.id };
  const target = (await f.delivery.installations("vllm")).find(
    (r) => r.refId === f.refId,
  )!.status!.context.target!;
  saveHelpSettings("vllm", { ...f.settings, origin: null });
  await f.help.change({ action: "select", target, edition: f.bundled.id });
  const chosen = (await f.preview())!;
  assert.equal(
    chosen.installations.find((r) => r.refId === f.refId)?.selected,
    f.bundled.id,
  );
  assert.equal(chosen.equivalent.status, "no-source");
  await f.preview(check, 412);
  const repo = f.settings.repositories![0]!;
  saveHelpSettings("vllm", {
    ...f.settings,
    repositories: [{ ...repo, series: { ...repo.series!, locale: "en" } }],
  });
  assert.equal((await f.preview())!.equivalent.status, "no-source");
  saveHelpSettings("vllm", {
    ...f.settings,
    enabled: false,
    pins: [
      {
        source: repo.series!.id,
        distribution: "vllm",
        version: "0.31.0",
        edition: f.bundled.id,
      },
    ],
  });
  renameSync(f.bin, f.bin + ".gone");
  const disabled = (await f.preview())!;
  assert.equal(
    disabled.installations.find((r) => r.refId === f.refId)?.reason,
    "disabled",
  );
  assert.equal(disabled.equivalent.status, "disabled");
  assert.deepEqual(
    disabled.references.find((r) => r.id === f.bundled.id)?.uses,
    ["pin", "active"],
  );
  await f.preview(check, 412);
  saveHelpSettings("vllm", f.settings);
  const missing = (await f.preview())!.installations.find(
    (r) => r.refId === f.refId,
  )!;
  assert.equal(missing.reason, "unavailable");
  assert.equal(missing.selected, f.bundled.id);
  writeFileSync(
    join(f.runtime, "vllm", "selections", "a".repeat(64) + ".json"),
    "{",
  );
  writeFileSync(join(f.tree, "source/help-source.json"), "{}");
  const invalid = (await f.preview())!;
  assert.equal(invalid.invalidSelections, true);
  assert.equal(invalid.invalidBundle, true);
  assert.equal(invalid.bundled, null);
  await f.preview(check, 412);
});
