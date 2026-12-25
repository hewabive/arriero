# Local engineering help editions

The owning node matches help against the [selected installation](ENGINE_ADAPTERS.md#installation-identity).
Two launchers at different paths can use different editions of the same engine. The selection follows
the instance kind and absolute launcher path. Replacing a binary, its libraries or a Python distribution
at that path triggers a new compatibility check. A running process may still have an older identity.

The reader runs offline. It first checks the enabled state and the selected edition. An installation
without an explicit selection can use the bundled snapshot if it matches. A missing or invalid
selection leaves the runtime catalog usable without a verified article. Adding files never changes
an active selection. Standalone browsing is independent of the selection.

## Matching

A manifest names one distribution and entrypoint. KTransformers requires explicit `sglang-kt` and
`kt-kernel` coverage. A target specifies an exact version, a full source commit or both. At least
one must match and known evidence must agree. A short commit from a binary can match a full hash
by prefix. Dirty builds and unknown identities have no automatic match.

`proposeHelpEdition` in `packages/core/src/engine-help.ts` filters reader contracts and distributions.
A compatible explicit pin takes precedence. A missing or incompatible pin stays unresolved. Otherwise
the primary target wins over a tested entry in `compatible`, then the highest editorial revision wins.
Conflicting identities and tied winners are rejected. This pure proposal never writes a selection.
[Source Sync](ARGUMENT_HELP_WORKFLOW.md) separately compares the author's checkout with bundled inputs.

## Directory format

Under `runtime/engine-help/<component>/editions/<id>/` the reader accepts only the following data.

- `manifest.json` follows `HelpManifestSchema` with schema and reader version 1. The component is
  `llama.cpp`, `vllm` or `sglang`. The manifest records the target, compatible targets, editorial
  revision, reviewed source commit, extractor revision, source hash and payload digest.
- `source/server-help.generated.md` for llama.cpp or `source/extract.json` for the Python engines.
  The source hash covers normalized llama help or the [declaration surface](ARGUMENT_SOURCE_EXTRACTION.md).
- `args/<slug>.md` contains UTF-8 articles with schema 1, a primary name and related flags.
  Related flags must have articles in the edition. The reader rejects links, unexpected files,
  more than 4096 articles, files over 4 MiB and total input over 32 MiB.

Digests use SHA-256 in lowercase hexadecimal. Sort the relative payload paths (ASCII, slash
separator) in ascending order, excluding `manifest.json`. For each path form a pair
`[path, sha256(fileBytes)]`. Hash the UTF-8 compact JSON array of pairs for `payloadDigest`.
Hash the compact UTF-8 JSON manifest with recursively sorted object keys and original array order
for the edition ID. The schema-1 release index holds `releases` with unique `id`, `manifest` and
`packageCommit`. Keeping the package commit in the index avoids a circular dependency.

The bundled provider maps the existing content trees onto this layout in memory. Version labels
are tied to reviewed source commits. A change to article bytes alone produces a new edition ID.
The llama.cpp reference takes its flags, defaults and allowed values from the edition's generated
table. The registry supplies canonical names, controls and preset keys. The runtime argument cache
retains only engine metadata. Help is attached after reading that cache.

## API and links

- `GET /api/llama-args?kind=…&binaryPath=…&refId=…` returns the installed catalog with
  `engineeringHelp`. The target carries the kind, path catalog ID and local runtime fingerprint.
  The context gives the edition ID, version, revision, provider and reason for the match or its absence.
- `PUT /api/engine-args/selection` accepts the returned `target` and an `action` of `select`
  (with `edition`), `rollback`, `disable` or `enable`. Selection requires an already available
  compatible edition. The node atomically saves current and previous IDs and the enabled state
  in `selections/<key>.json` beside `editions/`. Disabling preserves the choice. Rollback
  revalidates the previous edition and survives a restart.
- The `reference` and `docs/:primaryName` routes under `/api/llama-args` and
  `/api/engine-args/:engineId` accept `edition` and the optional target fields `kind`, `refId`
  and `fingerprint`. Omit these parameters for the standalone bundled reference. An explicit
  edition can be browsed even when it is incompatible. The UI marks unverified references.

Links preserve the node, target and edition across articles. An available old edition stays
readable after rollback. A removed edition, disabled target or changed fingerprint returns HTTP 410.
Refresh the installation catalog to obtain a current link.
