import {
  ArgumentCatalogSchema,
  HelpManifestSchema,
  HelpReleaseIndexSchema,
  LlamaArgumentEngineeringDocSchema,
  discoverHelpEdition,
  helpEntrypoint,
  proposeHelpEdition,
  type EngineInstallationIdentity,
  type HelpTarget,
} from "@arriero/core";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { edition, stage, install, vllmBundle } from "../test/help-editions.js";
import { loadModeB10354, loadModeB11539 } from "../test/llama-help.js";
import { registerArgumentRoutes } from "../routes/arguments.routes.js";
import { bundledEdition, localEdition, payloadDigest } from "./editions.js";
import { HelpRepository } from "./repository.js";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "help-editions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const identity: EngineInstallationIdentity = {
  kind: "vllm",
  entrypoint: "/env/bin/vllm",
  distribution: "vllm",
  version: "1.0",
  commit: null,
  tag: null,
  dirty: null,
  evidence: "environment",
  dependencies: {},
  fingerprint: "a".repeat(64),
};

test("proposal orders supported releases by pin, exactness and revision independently of input order", () => {
  const old = edition();
  const fix = edition({ revision: 2 });
  const compatible = edition({
    target: { version: "2.0" },
    compatible: [{ version: "1.0" }],
    revision: 10,
  });
  const future = edition({ reader: 2, revision: 20 });
  const { releases } = HelpReleaseIndexSchema.parse({
    schema: 1,
    releases: [future, compatible, old, fix].map((e) => ({
      ...e,
      packageCommit: "b".repeat(40),
    })),
  });
  assert.equal(
    HelpReleaseIndexSchema.safeParse({
      schema: 1,
      releases: [...releases, releases[0]],
    }).success,
    false,
  );
  for (const choices of [releases, [...releases].reverse()]) {
    const best = proposeHelpEdition(identity, choices);
    assert.equal(best.edition?.id, fix.id);
    assert.equal(best.edition?.packageCommit, "b".repeat(40));
    assert.equal(best.reason, "exact");
    assert.equal(
      proposeHelpEdition(identity, choices, old.id).edition?.id,
      old.id,
    );
    assert.equal(
      proposeHelpEdition(identity, choices, compatible.id).reason,
      "compatible",
    );
    for (const pin of [future.id, "0".repeat(64)]) {
      assert.deepEqual(proposeHelpEdition(identity, choices, pin), {
        edition: null,
        reason: "unavailable-pin",
      });
    }
  }
  assert.equal(
    proposeHelpEdition(identity, [
      old,
      edition({ payloadDigest: "e".repeat(64) }),
    ]).reason,
    "conflict",
  );
  assert.equal(proposeHelpEdition(identity, [compatible]).reason, "compatible");
  assert.equal(
    proposeHelpEdition(identity, [compatible], null, "exact").reason,
    "incompatible",
  );
  assert.equal(
    proposeHelpEdition({ ...identity, version: "3.0" }, [compatible]).reason,
    "incompatible",
  );
  assert.equal(
    proposeHelpEdition({ ...identity, dirty: true }, [old]).reason,
    "dirty",
  );
  assert.equal(
    proposeHelpEdition({ ...identity, evidence: "unknown" }, [old]).reason,
    "unknown",
  );
});

test("vLLM CPU packages prefer publisher coverage over the matching base release", () => {
  const cpu = { ...identity, version: "1.2.3+cpu" };
  const target = { version: "1.2.3" };
  const base = edition({ target, revision: 2 });
  const old = edition({ target });
  const tested = edition({ compatible: [{ version: cpu.version }] });
  const exact = edition({ target: { version: cpu.version } });
  const choices = [base, old, tested, exact];
  assert.equal(discoverHelpEdition(cpu, choices).edition, exact);
  assert.equal(discoverHelpEdition(cpu, [base, tested]).edition, tested);
  assert.equal(proposeHelpEdition(cpu, choices, old.id).edition, old);
  assert.deepEqual(discoverHelpEdition(cpu, [old, base]), {
    edition: base,
    reason: "cpu-base",
  });
  assert.equal(
    proposeHelpEdition(cpu, [base], null, "exact").reason,
    "incompatible",
  );
  assert.equal(
    proposeHelpEdition(cpu, [base], old.id).reason,
    "unavailable-pin",
  );
  assert.equal(
    proposeHelpEdition(cpu, [
      base,
      edition({ target, revision: 2, payloadDigest: "f".repeat(64) }),
    ]).reason,
    "conflict",
  );
  assert.equal(
    proposeHelpEdition(cpu, [
      ...choices,
      edition({ target: exact.manifest.target, payloadDigest: "f".repeat(64) }),
    ]).reason,
    "conflict",
  );
  assert.equal(
    proposeHelpEdition(cpu, [edition({ compatible: [target] })]).edition,
    null,
  );
  assert.equal(
    proposeHelpEdition({ ...cpu, commit: "a".repeat(40) }, [
      edition({ target: { ...target, commit: "b".repeat(40) } }),
    ]).edition,
    null,
  );
  for (const version of [
    "1.2.4+cpu",
    "1.2.3+cu130",
    "1.2.3+custom",
    "1.2.3+cpu.dev1",
    "1.2.3rc1+cpu",
    "1.2.3.dev1+cpu",
  ])
    assert.equal(
      discoverHelpEdition({ ...cpu, version }, [base]).edition,
      null,
    );
  assert.equal(
    proposeHelpEdition({ ...cpu, evidence: "unknown" }, [base]).reason,
    "unknown",
  );
  assert.equal(
    proposeHelpEdition({ ...cpu, dirty: true }, [base]).reason,
    "dirty",
  );
  const sglang = edition({
    component: "sglang",
    distribution: "sglang",
    entrypoint: helpEntrypoint("sglang"),
    target,
  });
  assert.equal(
    proposeHelpEdition({ ...cpu, kind: "sglang", distribution: "sglang" }, [
      sglang,
    ]).edition,
    null,
  );
});

test("a build must agree with the commit and KTransformers needs explicit package coverage", () => {
  const llama = edition({
    component: "llama.cpp",
    distribution: "llama.cpp",
    entrypoint: "llama-server",
    target: { version: "b12", commit: "a".repeat(40) },
  });
  const build = {
    ...identity,
    kind: "llama-server" as const,
    distribution: "llama.cpp" as const,
    version: "b12",
    commit: "a".repeat(9),
  };
  assert.equal(proposeHelpEdition(build, [llama]).reason, "exact");
  const ambiguous = edition({
    ...llama.manifest,
    target: { version: "b12", commit: "a".repeat(39) + "f" },
    revision: 2,
  });
  assert.equal(
    proposeHelpEdition(build, [llama, ambiguous]).reason,
    "conflict",
  );
  assert.equal(
    proposeHelpEdition({ ...build, commit: "b".repeat(9) }, [llama]).edition,
    null,
  );
  const sglang = edition({
    component: "sglang",
    distribution: "sglang",
    entrypoint: helpEntrypoint("sglang"),
  });
  const kt = {
    ...identity,
    kind: "ktransformers" as const,
    distribution: "sglang-kt" as const,
    dependencies: { "kt-kernel": "1.0" },
  };
  assert.equal(proposeHelpEdition(kt, [sglang]).edition, null);
  assert.equal(
    HelpManifestSchema.safeParse({
      ...sglang.manifest,
      distribution: "sglang-kt",
    }).success,
    false,
  );
  const specific = edition({
    ...sglang.manifest,
    distribution: "sglang-kt",
    target: { version: "1.0", kernelVersion: "1.0" },
  });
  assert.equal(proposeHelpEdition(kt, [specific]).reason, "exact");
  assert.equal(
    proposeHelpEdition({ ...kt, dependencies: { "kt-kernel": "0.9" } }, [
      specific,
    ]).edition,
    null,
  );
});

function node(root: string, contentRoot = join(root, "empty-content")) {
  const app = new Hono();
  registerArgumentRoutes(app, new HelpRepository(root, contentRoot));
  const catalog = async (url: string) => {
    const response = await app.request(url);
    const body = (await response.json()) as { data: unknown };
    assert.equal(response.status, 200, JSON.stringify(body).slice(0, 150));
    return ArgumentCatalogSchema.parse(body.data);
  };
  const change = async (
    target: HelpTarget,
    action: string,
    edition?: string,
    status = 200,
  ) => {
    const response = await app.request("/api/engine-args/selection", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, action, edition }),
    });
    assert.equal(response.status, status, await response.text());
  };
  return { app, catalog, change };
}

test("node-local activation, side-by-side vLLM, correction, rollback, restart and stale links work offline", async (t) => {
  const root = temp(t);
  const first = install(join(root, "vllm-a"), "1.0");
  const second = install(join(root, "vllm-b"), "2.0");
  const host = join(root, "node-a");
  const a = node(host);
  const b = node(join(root, "node-b"));
  const initial = await a.catalog(first.url);
  assert.equal(initial.engineeringHelp?.reason, "missing");
  const target = initial.engineeringHelp!.target!;
  const target2 = (await a.catalog(second.url)).engineeringHelp!.target!;
  const v1 = stage(host, "1.0", 1, "first");
  const v2 = stage(host, "2.0", 1, "second");
  await a.change(target, "select", v2.id, 400);
  await a.change(target, "select", v1.id);
  await a.change(target2, "select", v2.id);
  const firstRead = await a.catalog(first.url);
  assert.equal(firstRead.options[0]?.doc.summary, "first");
  assert.equal(firstRead.options[0]?.help, initial.options[0]?.help);
  assert.equal(firstRead.options.length, initial.options.length);
  assert.equal((await b.catalog(first.url)).engineeringHelp?.reason, "missing");
  const fix = stage(host, "1.0", 2, "corrected");
  assert.equal((await a.catalog(first.url)).engineeringHelp?.edition, v1.id);
  await a.change(target, "select", fix.id);
  const corrected = await a.catalog(first.url);
  assert.equal(corrected.options[0]?.doc.summary, "corrected");
  assert.equal(corrected.source.hash, initial.source.hash);
  assert.equal((await a.catalog(second.url)).options[0]?.doc.summary, "second");
  const query = new URLSearchParams({ ...target, edition: fix.id });
  const article = `/api/engine-args/vllm/docs/--dtype?${query}`;
  const ref = await a.catalog(`/api/engine-args/vllm/reference?${query}`);
  assert.equal(ref.engineeringHelp?.reason, "exact");
  assert.equal(ref.options.length, 2);
  const manual = await a.catalog(
    `/api/engine-args/vllm/reference?edition=${v2.id}`,
  );
  assert.equal(manual.engineeringHelp?.reason, "manual");
  const mismatched = await a.catalog(
    `/api/engine-args/vllm/reference?${new URLSearchParams({ ...target, edition: v2.id })}`,
  );
  assert.equal(mismatched.engineeringHelp?.reason, "incompatible");
  await a.change(target, "rollback");
  const restart = node(host);
  assert.equal(
    (await restart.catalog(first.url)).engineeringHelp?.edition,
    v1.id,
  );
  const response = (await (await restart.app.request(article)).json()) as {
    data: unknown;
  };
  const doc = LlamaArgumentEngineeringDocSchema.parse(response.data);
  assert.ok(doc.markdown.includes("corrected"));
  assert.deepEqual(doc.frontmatter.related, ["--port"]);
  assert.equal((await b.app.request(article)).status, 410);
  rmSync(fix.directory, { recursive: true });
  assert.equal((await restart.app.request(article)).status, 410);
  await restart.change(target, "disable");
  assert.equal(
    (await restart.catalog(first.url)).engineeringHelp?.reason,
    "disabled",
  );
  const disabled = new URLSearchParams({ ...target, edition: v1.id });
  assert.equal(
    (
      await restart.app.request(
        `/api/engine-args/vllm/docs/--dtype?${disabled}`,
      )
    ).status,
    410,
  );
  assert.equal(
    (await restart.app.request(`/api/engine-args/vllm/reference?${disabled}`))
      .status,
    410,
  );
  await restart.change(target, "enable");
  assert.equal(
    (await restart.catalog(first.url)).engineeringHelp?.edition,
    v1.id,
  );
  writeFileSync(first.metadata, "Name: vllm\nVersion: 2.0\n");
  assert.equal(
    (await restart.catalog(first.url)).engineeringHelp?.reason,
    "incompatible",
  );
  await restart.change(target, "select", v1.id, 410);
  rmSync(first.metadata);
  assert.equal(
    (await restart.catalog(first.url)).engineeringHelp?.reason,
    "unknown",
  );
});

test("changed payloads and symlinks cannot reuse validated editions", (t) => {
  const root = temp(t);
  const v1 = stage(root, "1.0", 1, "first");
  const read = () => localEdition("vllm", join(root, "vllm"), v1.id);
  assert.equal(read()?.articles.size, 2);
  const path = join(v1.directory, "args/dtype.md");
  writeFileSync(path, "tampered");
  assert.throws(read, /mismatch/);
  rmSync(path);
  symlinkSync("port.md", path);
  assert.throws(read, /payload/);
});

test("a CPU package needs explicit selection even with bundled help or a previous exact selection at the same path", async (t) => {
  const root = temp(t);
  const { content } = vllmBundle(root);
  const { catalog, change } = node(root, content);
  const { url, metadata } = install(join(root, "vllm"), "0.31.0+cpu");
  const initial = await catalog(url);
  assert.equal(initial.engineeringHelp?.edition, null);
  assert.equal(initial.options[0]?.doc.exists, false);
  const id = bundledEdition("vllm", content)!.id;
  await change(initial.engineeringHelp!.target!, "select", id);
  const selected = await node(root, content).catalog(url);
  assert.equal(selected.engineeringHelp?.reason, "cpu-base");
  assert.equal(selected.options[0]?.doc.summary, "first");
  assert.equal(selected.source.hash, initial.source.hash);

  writeFileSync(metadata, "Name: vllm\nVersion: 0.31.0\n");
  const exact = (await catalog(url)).engineeringHelp!;
  assert.equal(exact.reason, "exact");
  await change(exact.target!, "select", id);
  writeFileSync(metadata, "Name: vllm\nVersion: 0.31.0+cpu\n");
  const replacement = (await catalog(url)).engineeringHelp!;
  assert.equal(replacement.edition, null);
  await change(replacement.target!, "select", id);
  writeFileSync(metadata, "Name: vllm\nVersion: 0.32.0+cpu\n");
  assert.equal((await catalog(url)).engineeringHelp?.edition, null);
  const manual = await catalog(`/api/engine-args/vllm/reference?edition=${id}`);
  assert.equal(manual.engineeringHelp?.reason, "manual");
  assert.equal(manual.options[0]?.doc.summary, "first");
});

test("only explicit legacy IDs retain articles and rollback, content changes expire old links", async (t) => {
  const root = temp(t);
  const { content, tree } = vllmBundle(root);
  const { url } = install(join(root, "vllm-bundled"), "0.31.0");
  const { app, catalog, change } = node(root, content);
  const initial = await catalog(url);
  assert.equal(initial.engineeringHelp?.reason, "missing");
  assert.equal(initial.options[0]?.doc.exists, false);
  const legacy = bundledEdition("vllm", content)!;
  const ref = "/api/engine-args/vllm/reference";
  assert.equal((await catalog(ref)).engineeringHelp?.edition, null);
  assert.equal(
    (await catalog(ref + "?edition=" + legacy.id)).options[0]?.doc.summary,
    "first",
  );
  const inventory = new HelpRepository(root, content);
  assert.deepEqual(inventory.copies("vllm"), []);
  assert.equal(
    (
      await app.request(
        "/api/engine-args/vllm/docs/--dtype?edition=" + legacy.id,
      )
    ).status,
    200,
  );
  await change(initial.engineeringHelp!.target!, "select", legacy.id);
  const before = await node(root, content).catalog(url);
  const help = before.engineeringHelp!;
  assert.equal(help.reason, "exact");
  assert.equal(help.provider, "bundled");
  assert.equal(before.options[0]?.doc.summary, "first");
  const path = join(tree, "args/dtype.md");
  const raw = readFileSync(path, "utf8");
  writeFileSync(path, raw.replaceAll("first", "other"));
  const after = await catalog(url);
  assert.equal(after.engineeringHelp?.edition, null);
  assert.equal(after.options[0]?.doc.exists, false);
  assert.equal(after.source.hash, before.source.hash);
  assert.equal(
    (
      await app.request(
        `/api/engine-args/vllm/docs/--dtype?edition=${help.edition}`,
      )
    ).status,
    410,
  );
  writeFileSync(path, raw);
  const local = stage(root, "0.31.0", 2, "local");
  await change(help.target!, "select", local.id);
  assert.equal((await catalog(url)).options[0]?.doc.summary, "local");
  assert.deepEqual(
    inventory.copies("vllm").find((copy) => copy.id === legacy.id)?.protectedBy,
    ["previous"],
  );
  await change(help.target!, "rollback");
  assert.equal((await catalog(url)).engineeringHelp?.edition, legacy.id);
  writeFileSync(path, "bad article");
  const invalid = await catalog(url);
  assert.equal(invalid.engineeringHelp?.reason, "invalid");
  assert.equal(invalid.options[0]?.doc.exists, false);
  assert.equal(invalid.options[0]?.help, before.options[0]?.help);
});

test("legacy llama.cpp headers survive self-update without changing bundled IDs or weakening downloaded payload validation", (t) => {
  const root = temp(t);
  const tree = join(root, "llama-args");
  const source = Buffer.from(
    "<!-- HELP_START -->\n| `-lm, --load-mode MODE` | model loading mode |\n<!-- HELP_END -->\n",
  );
  const sourceHash = createHash("sha256").update(source).digest("hex");
  const article =
    "---\nschema: 1\nprimaryName: --load-mode\ntitle: Mode\nsummary: Mode\nrelated: []\n---\n# Mode\n\ncategory: example\n";
  const legacy = article.replace(
    "related:",
    "category: legacy\nvalueType: flag\nestimation: exits\nvalueHint: N\ncontrolKind: flag\npresetSupport: supported\naliases:\n  - --old\nallowedValues: []\nenv:\n  - LLAMA_OLD\nrelated:",
  );
  const path = join(tree, "llama-server", "load-mode.md");
  mkdirSync(join(tree, "llama-server"), { recursive: true });
  mkdirSync(join(tree, "source"));
  writeFileSync(join(tree, "source", "server-help.generated.md"), source);
  writeFileSync(
    join(tree, "source", "help-source.json"),
    JSON.stringify({ llamaCppCommit: "a".repeat(40), hash: sourceHash }),
  );
  writeFileSync(path, article);
  const original = bundledEdition("llama.cpp", root)!;
  writeFileSync(path, legacy);
  const upgrade = bundledEdition("llama.cpp", root)!;
  assert.equal(upgrade.id, original.id);
  assert.deepEqual(upgrade.articles, original.articles);
  assert.deepEqual(upgrade.options, original.options);
  assert.equal(readFileSync(path, "utf8"), legacy);
  const dest = join(root, "editions", original.id);
  mkdirSync(join(dest, "args"), { recursive: true });
  mkdirSync(join(dest, "source"));
  writeFileSync(join(dest, "manifest.json"), JSON.stringify(original.manifest));
  writeFileSync(join(dest, "source", "server-help.generated.md"), source);
  const external = join(dest, "args", "load-mode.md");
  writeFileSync(external, article);
  assert.equal(localEdition("llama.cpp", root, original.id)?.id, original.id);
  writeFileSync(external, legacy);
  assert.throws(
    () => localEdition("llama.cpp", root, original.id),
    /payload mismatch/,
  );
});

test("llama.cpp references take flags, defaults and choices from their own generated table", async (t) => {
  const root = temp(t);
  const { catalog } = node(root);
  for (const [version, help, expected] of [
    ["b10354", loadModeB10354, "mmap"],
    ["b11539", loadModeB11539, "auto"],
  ] as const) {
    const description = help
      .slice(help.indexOf("model loading mode"))
      .replace(/\n +/g, "<br/>");
    const source = Buffer.from(
      `<!-- HELP_START -->\n| \`-lm, --load-mode MODE\` | ${description} |\n<!-- HELP_END -->\n`,
    );
    const files = new Map([
      ["source/server-help.generated.md", source],
      [
        "args/load-mode.md",
        Buffer.from(
          `---\nschema: 1\nprimaryName: --load-mode\nrelated: []\n---\n# --load-mode\n\n${version}\n`,
        ),
      ],
    ]);
    const release = edition({
      component: "llama.cpp",
      distribution: "llama.cpp",
      entrypoint: "llama-server",
      target: { version },
      sourceHash: createHash("sha256").update(source).digest("hex"),
      payloadDigest: payloadDigest(files),
    });
    const dest = join(root, "llama.cpp", "editions", release.id);
    for (const folder of ["args", "source"])
      mkdirSync(join(dest, folder), { recursive: true });
    for (const [name, bytes] of files) writeFileSync(join(dest, name), bytes);
    writeFileSync(
      join(dest, "manifest.json"),
      JSON.stringify(release.manifest),
    );
    const reference = await catalog(
      "/api/llama-args/reference?edition=" + release.id,
    );
    const flags = reference.options.filter((option) =>
      option.primaryName.startsWith("-"),
    );
    assert.equal(flags.length, 1);
    const mode = flags[0]!;
    assert.equal(mode.compatibility.presentInBinary, false);
    assert.equal(mode.doc.summary, version);
    assert.equal(mode.defaultValue, expected);
    assert.equal(mode.allowedValues.includes("auto"), expected === "auto");
    assert.deepEqual(mode.names, ["-lm", "--load-mode"]);
  }
});

test("base tag discovery is reference-only and respects actual releases, policies, pins and evidence", () => {
  const baseRelease = { tag: "b10", commit: "a".repeat(40), distance: 2 };
  const build: EngineInstallationIdentity = {
    ...identity,
    kind: "llama-server",
    distribution: "llama.cpp",
    evidence: "build",
    dirty: false,
    commit: "b".repeat(40),
    version: "b12",
    baseRelease,
  };
  const target = { version: "b10", commit: baseRelease.commit };
  const base = edition({
    component: "llama.cpp",
    distribution: "llama.cpp",
    entrypoint: "llama-server",
    target,
  });
  const actual = { version: "b12", commit: build.commit! };
  const earlier = { version: "b9", commit: "d".repeat(40) };
  const exact = edition({ ...base.manifest, target: actual });
  const compatible = edition({
    ...base.manifest,
    target: earlier,
    compatible: [actual],
  });
  const reviewed = edition({
    ...base.manifest,
    target: earlier,
    compatible: [target],
  });
  const other = edition({ ...base.manifest, revision: 2 });
  const discover = discoverHelpEdition;
  assert.deepEqual(discover(build, [base, other, reviewed]), {
    edition: other,
    reason: "base",
  });
  assert.deepEqual(discover(build, [reviewed]), {
    edition: reviewed,
    reason: "base",
  });
  assert.equal(proposeHelpEdition(build, [base, reviewed]).edition, null);
  assert.equal(discover(build, [base, compatible]).reason, "compatible");
  assert.equal(discover(build, [base, compatible, exact]).reason, "exact");
  assert.equal(
    discover(build, [base, other], base.id).reason,
    "unavailable-pin",
  );
  assert.equal(discover(build, [base], null, "exact").edition, null);
  assert.equal(
    discover(build, [
      base,
      edition({ ...base.manifest, extractorRevision: "other" }),
    ]).reason,
    "conflict",
  );
  for (const invalid of [
    { target: { version: "b10" } },
    { target: { commit: baseRelease.commit } },
    { target: { ...target, commit: "f".repeat(40) } },
    { reader: 2 },
  ])
    assert.equal(
      discover(build, [edition({ ...base.manifest, ...invalid })]).edition,
      null,
    );
  for (const override of [
    { dirty: true },
    { dirty: null },
    { tag: "b12" },
    { evidence: "version" as const },
    { commit: null },
    { commit: baseRelease.commit },
    { baseRelease: undefined },
    { baseRelease: { ...baseRelease, distance: 0 } },
  ])
    assert.equal(discover({ ...build, ...override }, [base]).edition, null);
});

test("a clean tagged build can discover an earlier reference without declaring compatibility", () => {
  const build: EngineInstallationIdentity = {
    ...identity,
    kind: "llama-server",
    distribution: "llama.cpp",
    evidence: "build",
    dirty: false,
    version: "b1000",
    tag: "b1000",
    commit: "a".repeat(40),
    baseRelease: { tag: "b1000", commit: "a".repeat(40), distance: 0 },
  };
  const release = (version: string, key: string, revision = 1) =>
    edition({
      component: "llama.cpp",
      distribution: "llama.cpp",
      entrypoint: "llama-server",
      target: { version, commit: key.repeat(40) },
      sourceCommit: key.repeat(40),
      revision,
    });
  const prior = release("b100", "b", 2);
  const editions = [
    release("b99", "d"),
    prior,
    release("b100", "b"),
    release("b1001", "c"),
  ];
  assert.deepEqual(discoverHelpEdition(build, editions), {
    reason: "earlier",
    edition: prior,
  });
  const { baseRelease, ...legacy } = build;
  assert.deepEqual(discoverHelpEdition(legacy, editions), {
    reason: "earlier",
    edition: prior,
  });
  assert.equal(proposeHelpEdition(build, editions).edition, null);
  assert.equal(
    discoverHelpEdition(build, editions, null, "exact").edition,
    null,
  );
  assert.equal(
    discoverHelpEdition(build, editions, prior.id).reason,
    "unavailable-pin",
  );
  assert.equal(
    discoverHelpEdition(build, [release("b1001", "c")]).edition,
    null,
  );
  assert.equal(
    discoverHelpEdition({ ...build, dirty: true }, editions).reason,
    "dirty",
  );
  assert.equal(
    discoverHelpEdition({ ...build, evidence: "version" }, editions).edition,
    null,
  );
  assert.equal(
    discoverHelpEdition({ ...build, version: "b101" }, editions).edition,
    null,
  );
  assert.equal(
    discoverHelpEdition({ ...build, tag: "b102" }, editions).edition,
    null,
  );
  assert.equal(
    discoverHelpEdition(
      { ...build, baseRelease: { ...baseRelease!, distance: 1 } },
      editions,
    ).edition,
    null,
  );
  assert.equal(
    discoverHelpEdition(build, [...editions, release("b100", "c")]).reason,
    "conflict",
  );
  assert.equal(
    discoverHelpEdition(build, [...editions, release("b1000", "d")]).reason,
    "conflict",
  );
  assert.equal(
    discoverHelpEdition(build, [...editions, release("b1000", "a")]).reason,
    "exact",
  );
});

test("bare installations offer controls without requiring an edition or redirecting an expired link", async (t) => {
  const root = temp(t);
  const { catalog, app } = node(root);
  for (const [prefix, example] of [
    ["/api/llama-args", "--ctx-size"],
    ["/api/engine-args/vllm", "--dtype"],
    ["/api/engine-args/sglang", "--model-path"],
  ] as const) {
    const path = prefix + "/reference";
    const record = await catalog(path);
    assert.equal(record.source.kind, "fallback");
    assert.equal(record.engineeringHelp?.reason, "missing");
    assert.equal(record.engineeringHelp?.edition, null);
    assert.ok(
      record.options.some((o) => o.names.includes(example)),
      prefix,
    );
    assert.ok(record.options.every((o) => !o.doc.exists));
    assert.equal(
      (await app.request(path + "?edition=" + "0".repeat(64))).status,
      410,
    );
  }
  const summaries = await (
    await app.request("/api/engine-args/references")
  ).json();
  for (const entry of summaries.data) {
    assert.equal(entry.documented, 0);
    assert.equal(
      entry.total,
      (await catalog("/api/engine-args/" + entry.engineId + "/reference"))
        .options.length,
    );
  }
  const external = stage(root, "2.0", 1, "independent");
  const base = "/api/engine-args/vllm/reference";
  assert.equal((await catalog(base)).engineeringHelp?.edition, null);
  assert.equal(
    (await catalog(base + "?edition=" + external.id)).engineeringHelp?.provider,
    "local",
  );
});
