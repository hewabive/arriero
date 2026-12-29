# Python engine declaration snapshots

Arriero reads a static declaration snapshot from each vLLM or SGLang help edition.
The developer runs the versioned extractors in the selected **publisher** checkout.
Follow the [authoring workflow](ARGUMENT_HELP_WORKFLOW.md#maintaining-an-edition) for
the pinned engine commit, extractor and editorial worktree. A single extractor can
miss registrations or fail on other versions. Installing an edition runs no publisher code.

Use [Check releases](SOURCE_REPOSITORIES.md#check-stable-releases) to compare source
versions. Use [Components](ENGINE_HELP_EDITIONS.md#operator-workflow) to choose help
for an installed distribution. The runtime catalog comes from the installed command
(`vllm serve --help=all` or the SGLang language server's `--help`). A fallback catalog
supplies provisional controls when that command fails. It cannot establish compatibility.
KTransformers requires explicit coverage for its distribution and kernel.

## What the reader checks

The edition contains `source/extract.json` and articles. Arriero checks the extract
schema, engine, entrypoint, article coverage and [edition digests](ENGINE_HELP_EDITIONS.md#directory-format).
The declaration hash covers the engine, entrypoint and ordered options with `flags`,
`group`, `help`, `choices`, `type`, `optional` (default false), `default`, `action` and
`hidden`. Moving a declaration can change `origin` without changing this hash. The payload
digest still covers the full file. Conditional registrations, plugin choices and effective
defaults may depend on hardware or other arguments. Review the implementation diff
even if the declaration hash is unchanged.

Retain both frozen reference snapshots under `content/engine-args/` for the
[upgrade path](SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help). Catalog
discovery and article quality checks work without engine sources or a Python interpreter.

## Output

```json
{
  "schema": 1,
  "engine": "vllm",
  "entrypoint": "vllm serve",
  "sourceFiles": ["vllm/engine/arg_utils.py", "..."],
  "options": [
    {
      "flags": ["--max-model-len"],
      "group": "ModelConfig",
      "help": "Model context length (prompt and output)...",
      "choices": null,
      "type": "int",
      "optional": true,
      "default": { "kind": "literal", "value": null },
      "action": null,
      "hidden": false,
      "origin": "vllm/config/model.py:ModelConfig.max_model_len"
    }
  ]
}
```

- `flags` — declared option strings, in argparse order, including the `--no-…`
  member of a `BooleanOptionalAction` pair and short aliases.
- `default` — `{"kind":"literal","value":…}` when the declaration is a literal,
  `{"kind":"expression","text":"…"}` when it is computed. Never a guessed value. The reference
  catalog renders literal defaults into `ArgumentOption.defaultValue` (strings verbatim, other
  literals as JSON, with expression, `None` and empty-string defaults left as `null`) — the same structural
  channel llama catalogs fill from the `(default: …)` help convention at parse time. Cached catalog
  rows and sidecars written before the field existed are backfilled from their stored help at the
  read boundary (`fillMissingDefaultValues` in `arguments/help-parser.ts`), so growing the option
  schema never forces a catalog regeneration. An explicitly stored value always wins over the
  help-derived one.
- `choices` — `null` when no static list is available. Declaration order is
  preserved. vLLM sorts choices when it renders help, so compare as sets.
- `type` — the declared value type normalized to `int`/`float`/`bool`/`str`/`path`/`json`/`list`/
  `dict`/`enum`, `null` when the annotation does not determine one. It drives the form control in the
  reference page (`arguments/engine-reference.ts`), where unresolved types use the reader’s fallback rules.
- `optional` — the declared type admits `None`. vLLM renders this as an extra `None` choice.
- `hidden` — declared with `argparse.SUPPRESS` as help text.
- `origin` — where a doc author should read the real behaviour.

For reproducibility, publishers sort options by primary flag and omit timestamps and absolute paths.

## Legacy comparison clients

`GET /api/engine-args/help-sources` returns an empty list for older dashboards.
The individual vLLM and SGLang reports and their `/diff` routes return HTTP 410 with
publisher instructions. The `llama-cpp` report and diff remain available. The corresponding
Python CLI options also direct authors to the publisher. Reading the reference catalog,
verifying packages and checking installed arguments remain independent of these routes.
