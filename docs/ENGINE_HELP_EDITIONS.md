# Engineering help editions

The owning node matches help against the [selected installation](ENGINE_ADAPTERS.md#installation-identity).
Two launchers at different paths can use different editions of the same engine. The selection follows
the instance kind and absolute launcher path. Replacing a binary, its libraries or a Python distribution
at that path triggers a new compatibility check. A running process may still have an older identity.

The reader runs offline. It first checks the enabled state and the selected edition. An installation
without an explicit selection can use the bundled snapshot if it matches. A missing or invalid
selection leaves the runtime catalog usable without a verified article. Adding files never changes
an active selection. Standalone browsing is independent of the selection.

## Operator workflow

Choose the node in the header and open **Engines → Components** (`#/components`). Select
llama.cpp, vLLM or SGLang. The SGLang source also serves KTransformers. The page lists launchers
from that node's path catalog, including inaccessible paths. Register a missing launcher there.

1. Set a trusted Git origin and match policy. Checks are manual. Refreshing the inventory reads
   local state without contacting Git.
2. Choose **Check for updates** on an installation. Review the proposed version, revision,
   match reason and commit. **Download** prepares a local copy. **Activate** shows the affected
   installations before saving the selection. Neither step restarts the engine.
3. Use **Pin edition** to keep a target on the current edition. A pin applies to every installation
   with that distribution and version or commit. Remove a pin before rolling back to a different
   ID. **Roll back** swaps the current and previous choices after local validation.
4. Use **Disable here** for a single installation or the source switch for the entire engine family.
   Both keep downloaded files and selections. Clearing the origin leaves a local-only source.
   Compatible available editions can then be selected directly without a Git check.
5. Use **Remove** on an unused downloaded copy to free space. Active, previous and pinned editions
   are protected even when a launcher is disabled or has left the catalog. A malformed selection
   blocks removal. Open links to removed copies expire.

**Open help** in an instance form follows the selected launcher. The edition picker in
**Arguments** browses local and bundled editions without changing an installation. Switching
editions from an installation link keeps the target for compatibility feedback. **Standalone
reference** drops that target. The **Sources** page compares bundled authoring inputs with the
upstream checkout independently of installed editions.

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

## Git publication

Each component has its own optional [source settings](CONFIG_FILES.md#engine-helpjson).
The publisher commits each complete edition at the repository root in the directory format above,
then tags that commit as `help/<id>`. Both lightweight and annotated tags work. The publisher
writes `index.json` on `refs/heads/main` with `schema` set to 1 and a `releases` array. Each entry
contains the edition ID, the full manifest and the 40-character package commit. A correction gets
a new editorial revision, ID and tag. Keep old tags available for older installations.

Configure a trusted origin. The node compares the advertised tag with the index, remembers the
first observed mapping for that origin and edition, then verifies the fetched commit again.
This detects a moved tag after review. The operator establishes trust in the initial publication.
The index cache is keyed by origin and reused only when the advertised branch commit matches.

The installer fetches shallowly into a temporary bare repository on the destination filesystem.
It reads the tree and blob bytes with Git plumbing, checks paths, modes and sizes, then writes
only regular, non-executable files. It skips worktree checkout, hooks, submodules, dependency
installation and builds. Size limits apply to the extracted payload. Allow extra space for the
incoming Git pack. The reader validates the staged edition before a directory rename publishes
it. A second atomic rename publishes the selection only on explicit activation.

Startup removes abandoned staging directories and checks editions referenced by local selections
and pins without contacting an origin. A crash between the two renames leaves the new edition
available for activation and the old selection intact. Published editions are retained, including
previous, pinned and currently open versions. Application self-update runs independently.

## Offline import

An operator can transfer a standalone Git bundle for each engine. This also works on a node
that skipped the release containing the matching bundled articles. For the first application
upgrade, check the [checkout handover](SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help).

Obtain the bundle and a trusted SHA-256 checksum from the publisher. Verify the checksum
before importing. Use a fresh directory readable by the owning node's API process. For example,
with a vLLM bundle and an independently verified checksum file containing its entry, run

```sh
sha256sum --check SHA256SUMS
git clone --bare --template= -- vllm.bundle vllm.git
git -C vllm.git fsck --strict
git -C vllm.git remote remove origin
git -C vllm.git show main:index.json
```

The bare repository must contain the index on `main` and all referenced `help/<id>` tags.
Set the vLLM source in **Engines → Components** to its absolute local URL, for example
`file:///srv/engine-help/vllm.git`. Record the previous source first. Check the installation,
review the proposed target and revision, then download and activate. A different version of
the same engine still needs its own match. Leave unmatched installations without a selection.
An existing pin remains in force.

Confirm the selected edition in the instance form. After activation the node can read it
offline. Restore the previous source URL or clear the URL for local-only operation. Keep
the component enabled. Import later bundles into fresh directories so a failed transfer
leaves the previous source available.

## Component jobs

Use the owning node's admin API under `/api/components/help`. A GET on the base path lists
settings. PUT `/:component` replaces one component's settings. A component accepts one mutation
at a time, including local selection changes. Competing writers receive HTTP 409.
Pass the source's `revision` as a quoted `If-Match` header when saving. A stale edit returns 412.

- GET `/:component/installations` lists identities, last check times, current proposals and
  per-installation status. The `expected` value guards local selection changes against stale previews.
- GET `/:component/editions` lists local and bundled manifests and protection reasons. DELETE
  `/:component/editions/:id` rechecks protection under the component lock and moves an unused
  local edition out of the reader's directory before deleting it.
- GET `/:component/latest` retrieves the latest job, including its phase log and cancellation state.

1. Obtain `target` from the installed argument catalog. GET `/status` with its `kind`, `refId` and
   `fingerprint` as query parameters to read local state. This works offline.
2. POST `/jobs` with `action` set to `check` and the target. Review `result.check.release` and
   the match reason. An unresolved proposal has a null release. A successful check leaves all
   installed editions and selections untouched.
3. POST `/jobs` with `action` set to `download`, the same `target`, `edition` from the proposed
   release ID and `review` from the check result. The node downloads and validates that release.
4. POST the same body with `action` set to `activate`. This works offline after download, including
   after a restart. Changes to the target, policy or active selection invalidate the review.
   Refresh the target and repeat the check in that case.

Each submission returns HTTP 202 and a job ID. Poll GET `/jobs/:id` for the result or POST
`/jobs/:id/cancel` with `{}` to request cancellation. Job history is in memory. The node persists
the latest review for each target. Status reports whether its candidate has been downloaded, or
whether the active edition is local when there is no candidate.

## API and links

- `GET /api/llama-args?kind=…&binaryPath=…&refId=…` returns the installed catalog with
  `engineeringHelp`. The target carries the kind, path catalog ID and local runtime fingerprint.
  The context gives the edition ID, version, revision, provider and reason for the match or its absence.
- `PUT /api/engine-args/selection` accepts the returned `target` and an `action` of `select`
  (with `edition`), `rollback`, `disable` or `enable`. Direct selection requires a compatible local
  or bundled edition and a null origin. With an origin use the reviewed activation job.
  Include the inventory’s `expected` value to reject stale changes with HTTP 410.
  The node atomically saves current and previous IDs and the enabled state
  in `selections/<key>.json` beside `editions/`. Disabling preserves the choice. Rollback
  revalidates the previous edition and survives a restart.
- The `reference` and `docs/:primaryName` routes under `/api/llama-args` and
  `/api/engine-args/:engineId` accept `edition` and the optional target fields `kind`, `refId`
  and `fingerprint`. Omit these parameters for the standalone bundled reference. An explicit
  edition can be browsed even when it is incompatible. The UI marks unverified references.

Links preserve the node, target and edition across articles. An available old edition stays
readable after rollback. A removed edition, disabled target or changed fingerprint returns HTTP 410.
Refresh the installation catalog to obtain a current link.
