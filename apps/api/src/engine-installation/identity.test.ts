import { EnvironmentCreateSchema } from "@arriero/core";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

import { cachedGpuLayersDefaults } from "../arguments/binary-defaults.js";
import {
  getArgumentCatalogAsync,
  getCurrentCachedCatalog,
} from "../arguments/catalog.js";
import { environmentDirectory, environmentEntrypoint } from "../envs/paths.js";
import { createEnvironmentSpec } from "../envs/repository.js";
import {
  createLlamaOriginRepository,
  runFixtureGit,
} from "../test/llama-origin.js";
import { runGit } from "../git/process.js";
import {
  parseLaunchSnapshot,
  serializeLaunchSnapshot,
} from "../process/launch-snapshot.js";
import {
  captureBuildSource,
  identifyInstallation,
  publishBuildIdentity,
} from "./identity.js";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "arriero-install-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function launcher(path: string, version: string) {
  writeFileSync(path, `#!/bin/sh\necho 'version: ${version}' >&2\n`, {
    mode: 0o755,
  });
}

test("side-by-side versions and replacement keep the launch evidence separate", async (t) => {
  const dir = temp(t);
  const first = join(dir, "llama-server");
  const second = join(dir, "other");
  launcher(first, "10354 (d2f83055d)");
  launcher(second, "0.6.0-dev (build 11539, commit 10a60cf30)");
  const before = await identifyInstallation("llama-server", first);
  assert.equal(before.version, "b10354");
  assert.equal(before.commit, "d2f83055d");
  const serialized = serializeLaunchSnapshot({
    binaryPath: first,
    cliArgs: [],
    env: {},
    cwd: dir,
    numa: null,
    rpcWorkers: [],
    installation: before,
  });
  const newer = await identifyInstallation("llama-server", second);
  assert.equal(newer.version, "b11539");
  assert.equal(newer.commit, "10a60cf30");
  assert.equal(newer.tag, null);
  launcher(first, "11539 (10a60cf30)");
  const replaced = await identifyInstallation("llama-server", first);
  assert.equal(replaced.version, newer.version);
  assert.notEqual(before.fingerprint, replaced.fingerprint);
  assert.notEqual(newer.fingerprint, replaced.fingerprint);
  assert.deepEqual(parseLaunchSnapshot(serialized)?.installation, before);
  launcher(first, "unavailable");
  assert.equal(
    (await identifyInstallation("llama-server", first)).evidence,
    "unknown",
  );
  assert.equal(
    (await identifyInstallation("llama-server", dir + "/missing")).fingerprint,
    null,
  );
});

test("build publication binds a dirty exact tag to the executable and its libraries without requiring the checkout at read time", async (t) => {
  const dir = temp(t);
  const repo = join(dir, "checkout");
  const path = join(dir, "llama-server");
  mkdirSync(repo);
  await runGit(repo, ["init"]);
  await runGit(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  ]);
  await runGit(repo, ["tag", "b123"]);
  writeFileSync(join(repo, "untracked"), "dirty");
  const source = await captureBuildSource(repo);
  assert.ok(source);
  launcher(path, `123 (${source.commit.slice(0, 9)})`);
  await publishBuildIdentity(path, repo, source);
  rmSync(repo, { recursive: true });
  assert.equal(await captureBuildSource(repo), null);
  const built = await identifyInstallation("llama-server", path);
  assert.equal(built.evidence, "build");
  assert.equal(built.dirty, true);
  assert.equal(built.baseRelease, undefined);
  assert.equal(built.tag, "b123");
  assert.equal(built.commit, source.commit);
  writeFileSync(join(dir, "libllama.so.0"), "replacement");
  const external = await identifyInstallation("llama-server", path);
  assert.equal(external.evidence, "version");
  assert.equal(external.tag, null);
  assert.equal(external.baseRelease, undefined);
  assert.notEqual(external.fingerprint, built.fingerprint);
});

test("changed libraries bypass the catalog memo, GPU defaults, database and sidecar", async (t) => {
  const dir = temp(t);
  const path = join(dir, "llama-server");
  const library = join(dir, "libggml.so");
  writeFileSync(
    path,
    `#!/bin/sh\necho "--gpu-layers N        layers (default: $(cat '${library}'))"\n`,
    { mode: 0o755 },
  );
  writeFileSync(library, "1");
  await getArgumentCatalogAsync(path, { docs: false });
  assert.equal(cachedGpuLayersDefaults(path).main, "1");
  writeFileSync(library, "22");
  assert.equal(getCurrentCachedCatalog(path), null);
  assert.equal(cachedGpuLayersDefaults(path).main, null);
  const next = await getArgumentCatalogAsync(path, { docs: false });
  assert.equal(next.cache.stale, true);
  assert.equal(
    next.options.find((option) => option.primaryName === "--gpu-layers")
      ?.defaultValue,
    "22",
  );
});

test("validated KTransformers pins stay distinct from SGLang and freeze invalidates an unchanged launcher", async () => {
  const spec = createEnvironmentSpec(
    EnvironmentCreateSchema.parse({
      engine: "ktransformers",
      version: "0.6.3.post1",
      pythonVersion: "3.12",
    }),
  );
  const dir = environmentDirectory(spec);
  const path = environmentEntrypoint(spec);
  mkdirSync(join(dir, "bin"), { recursive: true });
  launcher(path, "ignored");
  launcher(join(dir, "bin", "python"), "ignored");
  const freeze = join(dir, "freeze.txt");
  writeFileSync(freeze, "sglang-kt==0.6.3.post1\nkt-kernel==0.6.3.post1\n");
  const installed = await identifyInstallation("ktransformers", path);
  assert.equal(installed.distribution, "sglang-kt");
  assert.equal(installed.evidence, "environment");
  assert.equal(installed.dependencies["kt-kernel"], "0.6.3.post1");
  assert.equal(
    (await identifyInstallation("sglang", path)).evidence,
    "unknown",
  );
  const options = { parserId: "sglang-help" as const };
  await getArgumentCatalogAsync(path, options);
  assert.equal((await getArgumentCatalogAsync(path, options)).cache.hit, true);
  writeFileSync(freeze, "sglang-kt==0.6.3.post1\n");
  const unverified = await identifyInstallation("ktransformers", path);
  assert.equal(unverified.version, null);
  assert.notEqual(unverified.fingerprint, installed.fingerprint);
  assert.equal(
    (await getArgumentCatalogAsync(path, options)).cache.stale,
    true,
  );
});

test("external venv evidence comes from realized distribution metadata", async (t) => {
  const root = temp(t);
  const path = join(root, "bin", "sglang");
  const info = join(
    root,
    "lib",
    "python3.12",
    "site-packages",
    "sglang-1.2.3.dist-info",
  );
  mkdirSync(info, { recursive: true });
  mkdirSync(join(root, "bin"));
  launcher(path, "unknown");
  writeFileSync(join(info, "METADATA"), "Name: sglang\nVersion: 1.2.3\n");
  const identity = await identifyInstallation("sglang", path);
  assert.equal(identity.distribution, "sglang");
  assert.equal(identity.version, "1.2.3");
  assert.equal(identity.evidence, "metadata");
  assert.equal(
    (await identifyInstallation("ktransformers", path)).version,
    null,
  );
});

test("base release is captured at build time and survives later tags and checkout changes", async (t) => {
  const dir = temp(t);
  const repo = createLlamaOriginRepository("base-release");
  const git = (...args: string[]) => runFixtureGit(repo, args);
  assert.equal((await captureBuildSource(repo))?.baseRelease, undefined);
  git("tag", "-a", "b120", "-m", "release");
  const base = git("rev-parse", "HEAD");
  const first = await captureBuildSource(repo);
  assert.deepEqual(first?.baseRelease, {
    tag: "b120",
    commit: base,
    distance: 0,
  });
  const binary = join(dir, "first");
  launcher(binary, `120 (${base.slice(0, 9)})`);
  await publishBuildIdentity(binary, repo, first);
  git("commit", "--allow-empty", "-m", "intermediate");
  git("tag", "b121-rc1");
  git("commit", "--allow-empty", "-m", "development");
  const source = await captureBuildSource(repo);
  assert.ok(source);
  assert.deepEqual(source.baseRelease, {
    tag: "b120",
    commit: base,
    distance: 2,
  });
  const second = join(dir, "second");
  launcher(second, `122 (${source.commit.slice(0, 9)})`);
  await publishBuildIdentity(second, repo, source);
  git("tag", "b121", "HEAD~1");
  const third = join(dir, "moved");
  launcher(third, `122 (${source.commit.slice(0, 9)})`);
  await publishBuildIdentity(third, repo, source);
  assert.equal(
    (await identifyInstallation("llama-server", third)).baseRelease,
    undefined,
  );
  git("commit", "--allow-empty", "-m", "next");
  git("tag", "b123");
  assert.equal((await captureBuildSource(repo))?.baseRelease?.tag, "b123");
  rmSync(repo, { recursive: true });
  const built = await identifyInstallation("llama-server", second);
  assert.equal(built.version, "b122");
  assert.equal(built.commit, source.commit);
  assert.equal(built.tag, null);
  assert.deepEqual(built.baseRelease, source.baseRelease);
  assert.deepEqual(
    (await identifyInstallation("llama-server", binary)).baseRelease,
    first?.baseRelease,
  );
  assert.deepEqual(
    parseLaunchSnapshot(
      serializeLaunchSnapshot({
        binaryPath: second,
        cliArgs: [],
        env: {},
        cwd: dir,
        numa: null,
        rpcWorkers: [],
        installation: built,
      }),
    )?.installation,
    built,
  );
});

test("nearest release considers every merge parent and refuses ties and shallow ancestry", async (t) => {
  const repo = createLlamaOriginRepository("base-merge");
  const git = (...args: string[]) => runFixtureGit(repo, args);
  git("tag", "b100");
  const side = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side");
  git("tag", "b99", side);
  git("commit", "--allow-empty", "-m", "primary");
  git("merge", "--no-ff", side, "-m", "merge");
  assert.deepEqual((await captureBuildSource(repo))?.baseRelease, {
    tag: "b99",
    commit: side,
    distance: 1,
  });
  const shallow = join(temp(t), "shallow");
  git("clone", "--depth=2", pathToFileURL(repo).href, shallow);
  assert.equal((await captureBuildSource(shallow))?.baseRelease, undefined);
  git("tag", "b101", "HEAD^1");
  assert.equal((await captureBuildSource(repo))?.baseRelease, undefined);
  git("tag", "b102");
  git("tag", "b103");
  assert.equal((await captureBuildSource(repo))?.baseRelease, undefined);
});
