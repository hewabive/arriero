# CLAUDE.md — content/ (engine argument documentation)

Read the [argument help workflow](../docs/ARGUMENT_HELP_WORKFLOW.md). Keep the bundled
articles, names, legacy headers and extracts frozen for the
[first self-update](../docs/SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help).
Use the selected publisher checkout for new releases and corrections. Arriero's
`args:docs:source-sync` compares the bundled snapshot with local sources. It is read-only.
`args:docs:quality` verifies the bundled baseline.

## Two article layouts

- `llama-args/llama-server/*.md` carries `schema`, `primaryName`, `title`, `summary` and `related`.
  Keep runtime fields in `apps/api/src/arguments/llama-registry.json`. The API validates that registry
  at startup. The installed binary supplies spellings, choices and defaults. The sync source is the
  `HELP_START`/`HELP_END` block in the configured llama.cpp checkout's `tools/server/README.md`,
  snapshotted into `llama-args/source/`. Only the stored snapshot hash is an automatic stale signal —
  individual doc files are not marked stale per commit.
- `engine-args/<engine>/args/<slug>.md` — **docs add prose only**. The committed declaration extract
  owns flags, group, choices and default, so frontmatter carries just `schema` / `engine` /
  `primaryName` / `title` / `summary` / `group` / `related`.

## Where the Python-engine surface comes from

vLLM and SGLang publish no help block, so the sync source is a **declaration extract** read from the
checkout by stdlib-`ast` scripts (`scripts/extract-args/vllm.py`, `scripts/extract-args/sglang.py`) —
no venv, no engine import, no GPU. One `help-source` adapter per engine
(`arguments/help-source-adapters.ts`, CLI `args:docs:source-sync -- --engine <id>`,
`GET /api/engine-args/help-sources`) compares it with the snapshot under `engine-args/<engine>/source/`; the stored
hash covers the argument surface only (`origin` excluded), and an unavailable extractor degrades to a
git commit-range signal instead of a fake in-sync.

The committed extract supplies the bundled **reference catalog**. `arguments/engine-reference.ts`
maps declarations to options. The [edition reader](../docs/ENGINE_HELP_EDITIONS.md) attaches Russian
help and serves `GET /api/engine-args/:engineId/reference` for `#/args/<engine>`.
Instance defaults save into the per-engine `engines.<id>` section of `argument-defaults.json`.
Contract and measured coverage: `docs/ARGUMENT_SOURCE_EXTRACTION.md`.

## The one structural default channel

`ArgumentOption.defaultValue`: llama help parsing derives it from the `(default: …)` convention, the
python reference maps the extract's literal `default`, and catalog read boundaries backfill it from
stored help (`fillMissingDefaultValues`). Cache reuse requires a matching runtime fingerprint.
Consumers (`arguments/binary-defaults.ts`, the estimators) read the field, **never** the prose.
