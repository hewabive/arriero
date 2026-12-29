import type { ArgumentCatalog } from "@arriero/core";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { llamaReferenceOptions } from "../arguments/catalog.js";
import { parseLlamaArgumentOptions } from "../arguments/help-parser.js";
import { readLlamaHelpEvidence } from "../engine-installation/llama-help.js";
import {
  createLlamaOriginRepository,
  runFixtureGit,
} from "../test/llama-origin.js";
import { compareLlamaOptions } from "./comparison.js";

test("build evidence reads a unique commit, ignoring HEAD, modified files and replace refs", async () => {
  const repo = createLlamaOriginRepository("help-objects");
  const git = (...args: string[]) => runFixtureGit(repo, args);
  mkdirSync(join(repo, "tools/server"), { recursive: true });
  mkdirSync(join(repo, "common"));
  const readme = join(repo, "tools/server/README.md");
  const parser = join(repo, "common/arg.cpp");
  const block =
    "<!-- HELP_START -->\n| `-t, --threads N` | threads |\n<!-- HELP_END -->\n";
  writeFileSync(readme, block.replaceAll("\n", "\r\n"));
  writeFileSync(parser, '{"--threads"}');
  git("add", ".");
  git("commit", "-m", "source");
  const before = git("rev-parse", "HEAD");
  const original = await readLlamaHelpEvidence(repo, before);
  assert.equal(original?.missingRows, 0);
  writeFileSync(readme, block);
  writeFileSync(parser, '{"--different"}');
  git("commit", "-am", "updated parser");
  const after = git("rev-parse", "HEAD");
  const changed = await readLlamaHelpEvidence(repo, after);
  assert.equal(changed?.sourceHash, original.sourceHash);
  assert.notEqual(changed?.parserHash, original.parserHash);
  assert.equal(changed?.missingRows, 1);
  git("replace", before, after);
  writeFileSync(readme, "changed locally");
  assert.deepEqual(
    await readLlamaHelpEvidence(repo, before.slice(0, 10)),
    original,
  );
  assert.equal(await readLlamaHelpEvidence(repo, "HEAD"), null);
  assert.equal(
    await readLlamaHelpEvidence(repo, git("rev-parse", "HEAD:common/arg.cpp")),
    null,
  );
  rmSync(repo, { recursive: true });
  assert.equal(await readLlamaHelpEvidence(repo, before), null);
});

test("CLI observations distinguish renamed aliases, absent flags, new options and unresolved values", () => {
  const reference = llamaReferenceOptions(
    [
      "| `-q, --quiet` | silent |",
      "| `--mode {auto,fast}` | mode (default: auto) |",
      "| `--disabled` | conditional |",
      "| `--threads N` | thread count |",
    ].join("\n"),
  );
  const cli: ArgumentCatalog = {
    generatedAt: new Date().toISOString(),
    binaryPath: "llama-server",
    source: {
      kind: "help",
      hash: "1".repeat(64),
      command: ["llama-server", "--help"],
      binarySize: 10,
      binaryModifiedAt: new Date().toISOString(),
    },
    cache: { hit: false, refreshed: true, stale: false },
    options: parseLlamaArgumentOptions(
      [
        "-q, --mute  silent",
        "--mode TYPE  mode (default: local)",
        "--threads N  thread count",
        "--extra N  extra",
      ].join("\n"),
    ),
  };
  const observed = compareLlamaOptions(reference, cli);
  assert.equal(observed?.matched, 1);
  assert.deepEqual(observed.absent, ["--disabled"]);
  assert.deepEqual(observed.added, ["--extra"]);
  assert.deepEqual(observed.changed, [
    { name: "--mode", fields: ["valueHint", "help", "default", "choices"] },
    { name: "--quiet", fields: ["aliases"] },
  ]);
  for (const kind of ["fallback", "reference"] as const)
    assert.equal(
      compareLlamaOptions(reference, {
        ...cli,
        source: { ...cli.source, kind },
      }),
      null,
    );
  assert.equal(
    compareLlamaOptions(reference, { ...cli, options: reference }),
    null,
  );
  assert.equal(
    compareLlamaOptions(reference, {
      ...cli,
      cache: { ...cli.cache, stale: true, refreshed: false },
    }),
    null,
  );
});
