# Argument Help Workflow

Bundled engineering help for engine arguments lives in `content/llama-args/llama-server/*.md` (llama.cpp) and
`content/engine-args/<engine>/args/*.md` (vLLM and SGLang). See [local editions](ENGINE_HELP_EDITIONS.md)
for installation matching and KTransformers coverage.

One workflow, two readers. llama.cpp syncs against the generated help block its upstream publishes;
the Python engines publish no such block, so they sync against a declaration extract read from the
checkout — described in `docs/ARGUMENT_SOURCE_EXTRACTION.md`, driven by
`args:docs:source-sync -- --engine <id>`. Snapshot, hash, diff and the `--write`-is-the-only-writer
rule are identical. The llama.cpp checklist also covers phantom rows and the runtime registry.

The API validates `apps/api/src/arguments/llama-registry.json` independently of the articles.
It owns canonical names, aliases, environment bindings, argument controls, preset rules and memory
estimation classes. Reference choices describe the documented surface. The installed catalog takes
spellings, defaults and choices from the selected binary and leaves uncertain sets open for input.
An article supplies only `schema`, `primaryName`, `title`, `summary` and `related`. Its filename must
match the canonical slug. Removing an article leaves the runtime catalog intact.

## Transition from article-backed controls

Publish new articles, corrections and targets in the [independent repositories](ENGINE_HELP_EDITIONS.md#repository-protocol),
following each publisher's own guide. The bundled snapshots below remain available for the
[first application upgrade](SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help).
During this transition, preserve the original llama.cpp filenames and runtime headers from
`e48a0b57` as well as both Python extracts. New readers strip historical controls in memory.
The full quality check compares the filenames, primary names and old control fields to the
migration baseline. A mismatch can affect a running process during a pull. Investigate the
changed inputs before retiring the baseline. Maintain new runtime behavior in the registry.

The following instructions describe the bundled snapshot tooling. Keep the transition
snapshots fixed while installations still run the article-backed registry.

## Source Of Truth

The synchronization source is the generated help block in the configured `llama.cpp` checkout:

```text
tools/server/README.md
<!-- HELP_START --> ... <!-- HELP_END -->
```

arriero stores a reviewed snapshot of that block in:

```text
content/llama-args/source/server-help.generated.md
content/llama-args/source/help-source.json
```

For the Python engines the same role is played by the declaration extract, snapshotted under
`content/engine-args/<engine>/source/` as `extract.json` plus `help-source.json`. The stored hash
covers the argument surface only (`origin` is excluded), so moving a declaration between files is not
drift while adding a choice is.

The stored hash is the only automatic stale signal. Individual Markdown files do not carry review statuses or per-file reviewed hashes.

## Prepare The Source Checkout

Before syncing, clone or pull each target checkout through arriero's Source Sync page
(`#/source-sync`), including registered external checkouts. Do not prepare it with ad hoc Git
commands. `--write` refuses a checkout that is missing, invalid or dirty, whose origin differs from
the configured one, or that is not on the ref its tracking policy selects
(`docs/SOURCE_REPOSITORIES.md` § Tracking policy): a detached HEAD for llama.cpp, anything but the
newest locally known stable release tag for vLLM and SGLang
(`apps/api/src/sources/repository.ts:sourceCheckoutProblems`). The check cannot see upstream, so pull
first; resolve any missing or uncertain source before reviewing a diff. `"inSync": true` proves only
that the snapshot matches the checkout read by the CLI, not that the checkout was prepared correctly.

## User Signal

The Sources page (`#/source-sync`) compares the bundled llama.cpp snapshot hash with the
generated help block in the configured checkout. The warning includes missing inputs, local
changes and phantom rows. Review the diff in the argument help check. The application tracks
snapshot drift as a whole. Each Python adapter shows the snapshot and checkout commits, sync
status, pending commits and an on-demand diff inside its repository panel. Writing a snapshot
remains a CLI action.

The [Components page](ENGINE_HELP_EDITIONS.md#operator-workflow) manages published editions
on the selected node. Arguments displays compatibility with the selected installation independently
of checkout drift.

## Agent Workflow — llama.cpp

This document is the source of truth. The repo-local skills are thin wrappers that point here, and
cover every engine:

```text
.claude/skills/arg-help-sync/SKILL.md   # Claude Code
.codex/skills/arg-help-sync/SKILL.md    # Codex
```

Useful commands:

```bash
pnpm --filter @arriero/api args:docs:source-sync
pnpm --filter @arriero/api args:docs:source-sync -- --diff
pnpm --filter @arriero/api args:docs:source-sync -- --write
pnpm --filter @arriero/api args:docs:quality
```

Steps:

1. Review the generated help diff (`--diff`). Identify only the arguments whose table rows were added, removed, or changed — do not review every argument just because the llama.cpp commit changed.
2. Verify each added/changed row against the actual source, not just the README. The generated help block can run ahead of the code: a doc-regeneration commit can add rows to `tools/server/README.md` without a matching `common/arg.cpp` change, so the row describes a flag the built binary does not accept (a "phantom" arg). The plain `args:docs:source-sync` report lists rows whose flags appear nowhere in the checkout's `common/arg.cpp` as `phantomRows` — treat a non-empty list as the phantom procedure trigger (step 5). The check is literal, so it cannot see per-example gating (`set_examples`); for a row that looks server-inapplicable, confirm against the built `llama-server --help`. See `docs/CASE_PHANTOM_HELP_ARGS.md`.
3. For each affected argument, edit the matching file in `content/llama-args/llama-server/*.md`. Then grep `content/llama-args/llama-server/` for mentions of each changed argument and fix cross-references in other docs whose claims the change invalidated — this is targeted repair, not a mass-edit.
4. For a new argument, create a focused Russian Engineering help file using nearby argument docs as the style reference: practical behavior, safe defaults, interactions, diagnostics, and relevant source/issue links. To find the upstream PR behind an added or changed help row, run `git log -S "<new help text>" --oneline -- common/arg.cpp` in the configured llama.cpp checkout.
   Add the corresponding canonical entry in `apps/api/src/arguments/llama-registry.json`. Set
   `estimation` to `normal` for ordinary options, `exits` for early termination, `preset-rewrite`
   for built-in presets that rewrite arguments, `remote-selector`, `remote-mmproj` or `remote-draft`
   for remote artifacts, or `router` for a changing set of child models. Verify aliases, environment
   bindings and preset support against the source before changing the registry. Keep older spellings
   needed to recognize an installed version. Review runtime changes independently from article text.
5. For a phantom arg (in the README help block but not in the source/binary), still write a doc, but add a `Статус в upstream` section: state it is not implemented in the current checkout, link the PR that introduced the README row, and note it will not appear in the arriero catalog (built from `--help`) until the feature lands. Do not present it as a working flag.
6. For a removed argument, delete the matching doc only after confirming it was not renamed or moved.
7. Once the docs match the new generated help, write the snapshot/hash with `--write`. Sync only
   against the checkout's own master state: verify claims in the configured checkout as it stands,
   never against an unmerged upstream branch or out-of-band (web) content — that documents behavior
   the built binary does not have (this happened with `--repeat-last-n`/`--dry-penalty-last-n`,
   fixed in 1adc2ba). Never hand-author the snapshot/metadata files — `--write` is the only writer;
   a stored `llamaCppCommit` unreachable from the checkout HEAD is reported as a `stored.error` by
   `args:docs:source-sync` and blocks the completion criteria.

Do not add `docStatus`, `reviewedLlamaCppCommit`, or `reviewedHelpHash` to docs. The stored source snapshot hash is the only synchronization signal.

## Agent Workflow — Python Engines

Same shape, different reader and different rules.

```bash
pnpm --filter @arriero/api args:docs:source-sync -- --engine <id>
pnpm --filter @arriero/api args:docs:source-sync -- --engine <id> --diff
pnpm --filter @arriero/api args:docs:source-sync -- --engine <id> --write
```

Steps:

1. Review the diff (`--diff`). It is already reduced to the argument surface — `+ flag`, `- flag`, `~ flag` with the changed fields — so work only those entries. A report whose `signal` is `commit-range` with `"inSync": null` is **not** a pass: the extractor could not run (no python3, no checkout, upstream refactor tripping a structural assert). Fix that before editing anything, or you are documenting against a stale snapshot.
2. Read the current extract before editing. `## Оригинальная справка` has to match the entry's `help` character for character, and `--write` has not run yet, so generate the new one to a scratch path: `python3 scripts/extract-args/<engine>.py --repo runtime/sources/<engine> --out <scratch>.json`.
3. Verify every changed entry against the checkout source, not the extract alone. The extract is a *declaration* of one commit; the argument catalog is still `--help` of the **installed** engine, so an argument can exist in the extract and not in the installed package — the same phenomenon as `docs/CASE_PHANTOM_HELP_ARGS.md`. Describe behaviour from the checkout and never assert "available in your build". The entry's `origin` points at the declaration (`path:Class.field`, relative to the checkout root); for SGLang the effective value is usually rewritten afterwards by the resolution pipeline `ServerArgs.resolve_once` runs (`__post_init__` only constructs and resolves nothing), whose handlers live under `python/sglang/srt/arg_groups/`, and that rewrite is the part worth documenting. To find the upstream PR behind a change, run `git log -S "<new help text>"` over the engine's declaration paths in the checkout.
4. Edit the matching `content/engine-args/<engine>/args/<slug>.md`, then grep that engine's `args/` directory for the changed flag and repair cross-references whose claims the change invalidated — targeted repair, not a mass-edit. A changed default invalidates neighbours most often, because other docs state it as background fact.
5. For a new argument, write the doc per `content/engine-args/<engine>/_agent-prompt.md` — the per-engine authoring contract covering structure, sections, style and `## Источники` conventions. The lint rejects runtime fields such as `estimation` in article frontmatter.
6. For an argument whose help became `Deprecated. Use --x instead.`, rewrite the doc as a deprecation doc — do not delete it, and do not leave the superseded mechanism described as current. The flag still parses, but its old machinery is often gone from the code entirely, so state what replaced it and where the translation happens (`_handle_deprecated_args` for SGLang). Delete a doc only once the argument is absent from the extract.
7. Once the docs match the new extract, write the snapshot with `--write`. Never hand-author the snapshot or metadata files.

## Engine Doc Frontmatter And Lint

`args:docs:quality` lints both trees; the engine rules live in `apps/api/src/arguments/docs-quality-lint.ts`.

Frontmatter is fixed — no other keys:

```yaml
---
schema: 1
engine: vllm
primaryName: "--max-model-len"
title: "--max-model-len"
summary: Russian, one or two practical sentences.
group: ModelConfig
related:
  - --max-num-seqs
---
```

Errors:

- a required field missing or empty: `schema`, `engine`, `primaryName`, `title`, `summary`, `related` (an empty list is allowed);
- an `estimation`, `valueType`, `aliases`, `allowedValues` or `env` key — that data lives in the extract and is never copied into a doc;
- an `engine` other than the directory the file sits in;
- a `primaryName` that is not the first flag of an extract entry, i.e. a doc for an argument that no longer exists;
- a file name other than the `argumentDocSlug` of `primaryName` plus `.md` (`apps/api/src/arguments/docs.ts`);
- a `group` other than the extract's; absent or `null` exactly when the extract declares none;
- a `related` flag absent from the same engine's extract (matched against every flag of an entry, not only the first), or pointing at the documented argument itself;
- the same stale template text llama docs are checked for (`TODO`, "нужно проверить", "создан автоматически", …).

Warning: the first sentence of the extract's `help` appears nowhere in the file — the doc was written without reading the declaration.

Coverage is reported per engine in the `engines` field of the report (`documented` of `total` arguments). An absent or empty `args/` directory is a clean pass: most arguments have no doc yet.

## Hygiene Rules

- Do not commit generated work-order text.
- Useful permanent changes belong in argument Markdown files, the source snapshot, or app code.
- If scratch notes are unavoidable, put them under `runtime/tmp/argument-help/`, start the file with `TEMPORARY - remove after task`, and delete it before final verification.
- Do not mass-edit all argument docs just because the llama.cpp commit changed.

## Completion Criteria

- The source diff has been reviewed.
- Affected docs are updated.
- Docs for removed arguments are deleted, not kept with a legacy status. An argument that still parses but is marked deprecated upstream is not a removed argument — it keeps a rewritten doc.
- `args:docs:source-sync` reports `"inSync": true` for the engine you touched — with `--engine <id>` for the Python engines, bare for llama.cpp. `"inSync": null` is a failure, not a pass.
- `args:docs:quality` passes.
- Commit gate: a sync commit normally touches only `content/` and `*.md`, so the docs-only fast
  gate from CLAUDE.md applies (`pnpm check:docs && pnpm format:check && pnpm --filter @arriero/api
  args:docs:quality`); any other file in the diff means full `pnpm check`.
