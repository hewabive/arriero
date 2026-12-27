# CLAUDE.md — content/ (engine argument documentation)

Russian "Engineering help" for engine arguments. **The update procedure for every engine lives in
`docs/ARGUMENT_HELP_WORKFLOW.md`** — one step list for llama.cpp, one for the Python engines
(estimation and phantom rows are llama-only). The repo-local skills `.claude/skills/arg-help-sync`
and `.codex/skills/arg-help-sync` are thin wrappers over that document. Maintenance CLIs (api
package): `args:docs:source-sync` (compare / `--diff` / `--write` the generated help snapshot) and
`args:docs:quality`.

The current tree preserves the [first self-update](../docs/SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help)
from article-backed launch controls. Keep the legacy llama.cpp headers and Python extracts intact.
Use the independent publisher repositories for releases and corrections.

## Two article layouts

- `llama-args/llama-server/*.md` carries `schema`, `primaryName`, `title`, `summary` and `related`.
  Keep runtime fields in `apps/api/src/arguments/llama-registry.json`. The API validates that registry
  at startup. The installed binary supplies spellings, choices and defaults. The sync source is the
  `HELP_START`/`HELP_END` block in the configured llama.cpp checkout's `tools/server/README.md`,
  snapshotted into `llama-args/source/`. Only the stored snapshot hash is an automatic stale signal —
  individual doc files are not marked stale per commit.
- `engine-args/<engine>/args/<slug>.md` — **docs add prose only**. The committed declaration extract
  owns flags, group, choices and default, so frontmatter carries just `schema` / `engine` /
  `primaryName` / `title` / `summary` / `group` / `related`. Per-engine authoring contract:
  `engine-args/<engine>/_agent-prompt.md`.

## Where the Python-engine surface comes from

vLLM and SGLang publish no help block, so the sync source is a **declaration extract** read from the
checkout by stdlib-`ast` scripts (`scripts/extract-args/vllm.py`, `scripts/extract-args/sglang.py`) —
no venv, no engine import, no GPU. One `help-source` adapter per engine
(`arguments/help-source-adapters.ts`, CLI `args:docs:source-sync -- --engine <id>`,
`GET /api/engine-args/help-sources`) snapshots it under `engine-args/<engine>/source/`; the stored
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
