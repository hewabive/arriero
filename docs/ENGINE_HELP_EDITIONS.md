# Engineering help editions

The owning node matches help against the [selected installation](ENGINE_ADAPTERS.md#installation-identity).
Two launchers at different paths can use different editions of the same engine. The selection follows
the instance kind and absolute launcher path. Replacing a binary, its libraries or a Python distribution
at that path triggers a new compatibility check. A running process may still have an older identity.

The reader runs offline. Installations start without an active edition. The CLI and
built-in argument controls remain available. Adding a repository, syncing developer
checkouts and downloading files never select an edition. Each launcher needs an
explicit activation. A missing or invalid selection leaves the runtime catalog usable.
Standalone browsing is independent of the selection.

Arriero retains the frozen articles for [older updaters](SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help)
and exact legacy IDs. Saved selections, pins, rollback destinations and links can still
refer to those IDs. New installations and the standalone catalog never fall back to
a frozen edition. The first activation records no previous edition unless a selection
was already saved.

## Operator workflow

Choose the node in the header and open **Engines → Components** (`#/components`). Select
llama.cpp, vLLM or SGLang. The SGLang source also serves KTransformers. The page lists launchers
from that node's path catalog, including inaccessible paths. Register a missing launcher there.

1. Choose **Add repository**. Check the suggested Russian repository URL or enter a
   trusted URL. Choose **Inspect repository**, review the publisher, language, collection ID
   and protocol, then **Add as default and save**. For more collections use **Manage
   repositories**, choose a default and match policy, and **Save sources**. Opening the
   page reads only local state.
2. Choose a repository on an installation and select **Check for updates**. Review the
   proposed target, revision, match reason, publisher and commit. **Install and activate**
   downloads, validates and selects an exact or publisher-compatible edition in one job.
   Replacing active help or sharing a path across entries requires confirmation.
   **Download only** leaves the selection unchanged for inspection and later **Activate**.
   CPU base releases need separate activation. Earlier llama.cpp references can be
   downloaded for reading and [compared locally](#compare-local-help). No engine restarts.
3. Use **Pin edition** to keep a target on the current edition. A pin applies to every installation
   with that distribution and version or commit in the same collection. Two translations can
   be pinned independently. **Roll back** restores the previous selection after checking the
   destination collection's pin. Unpin before restoring a conflicting revision in that collection.
4. Use **Disable here** for a single installation or the source switch for the entire engine family.
   Both keep downloaded files and selections. Clearing the origin leaves a local-only source.
   Compatible available editions can then be selected directly without a Git check.
5. Use **Remove** on an unused downloaded copy to free space. Active, previous and pinned editions
   are protected even when a launcher is disabled or has left the catalog. A malformed selection
   blocks removal. Open links to removed copies expire.

**Open help** in an instance form follows the selected launcher. The edition picker in
**Arguments** browses downloaded editions without changing an installation. Switching
editions keeps the current argument in the link. An installation link also keeps the target for compatibility feedback. **Standalone
reference** drops that target. The **Sources** page checks llama.cpp integration drift and
[stable Python releases](SOURCE_REPOSITORIES.md#check-stable-releases) independently of installed editions.

## Using Arguments without an edition

The **Argument source** picker in **Engines → Arguments** lists the standalone
reference, registered launchers and available editions. Choosing a launcher
requests its CLI catalog and applies the usual help selection for that launcher.
A CLI choice is local to the view. Selecting an edition opens its ID for reading
without changing the launcher's saved selection. Opening an expired edition link
still returns HTTP 410. Select another source to continue.

With or without help, the standalone reference
shows the llama.cpp registry or the smaller built-in vLLM and SGLang option
sets. These are fallback controls. They cannot establish what a particular
binary supports. Installed editions remain explicit choices when help is enabled.
For unknown flags use the instance form's raw argument editor.

Saved defaults outside the current catalog remain listed separately. Their
values can be updated or unpinned without installing an edition. An unreadable
defaults file blocks editing to avoid replacing other engine sections.

## Preview without bundled help

On **Engines → Components**, select a node and engine, then **Check legacy references**.
This is a read-only snapshot. Opening it reads local files and checks enabled launcher identities
using the same probes as the installations list. It does not contact Git or run a CLI comparison.
Disabled entries retain their saved choices. An inaccessible launcher cannot establish coverage.

- A **Bundled selection** depends on the recorded legacy ID. Use the normal check,
  download and activation flow to replace it. Review any conflicting pin first.
- A **Local selection** keeps its files. Check the previous ID separately. Activating a
  downloaded edition over a legacy selection saves that legacy ID for rollback. A local previous
  copy still needs to pass the usual compatibility and pin checks at rollback time.
- The report includes pins and saved references even for launchers no longer listed.
  Resolve missing or invalid files and unreadable selections before drawing conclusions.
  The match reason describes the source of coverage. It does not measure working CLI options.
- The standalone catalog always uses argument controls. A link containing an edition ID
  needs that exact ID to remain readable on the same node. Save new links if the replacement
  has a different ID. The preview cannot enumerate browser bookmarks.

**Matching publication** checks for a copy of the frozen Russian edition from the reviewed
default repository. The local check uses validated files, recorded provenance and both
immutable tag bindings. **Verify in repository** explicitly contacts the configured default
and reads its current index, package tag and data into a temporary directory. It leaves
the node's caches, checks, downloads, pins and selections unchanged. A missing descriptor,
another language or a local-only configuration prevents network verification. No other
publisher is selected automatically.

The comparison checks the full manifest and payload, allowing only the extractor revision
to differ. This accounts for imported articles whose original edition ID differs. A newer
editorial revision, an ambiguous match or a different engine target requires separate review.
Verification never grants activation, changes a pin or redirects a link. When an engine
check offers a newer revision, review that edition independently.

## Matching

A manifest names one distribution and entrypoint. KTransformers requires explicit `sglang-kt` and
`kt-kernel` coverage. A target specifies an exact version, a full source commit or both. At least
one must match and known evidence must agree. A short commit from a binary can match a full hash
by prefix. Dirty builds and unknown identities have no automatic match.

`proposeHelpEdition` in `packages/core/src/engine-help.ts` filters reader contracts and distributions.
A compatible explicit pin takes precedence. A missing or incompatible pin stays unresolved. Otherwise
the primary target wins over a tested entry in `compatible`, then the highest editorial revision wins.
Conflicting identities and tied winners are rejected. This pure proposal never writes a selection.
[Sources](SOURCE_REPOSITORIES.md#interpret-coverage) compares registered publisher editions with engine checkouts independently of installation choices.

### vLLM CPU packages

For an installed `0.36.0+cpu`, Arriero first checks the full package version against primary
and publisher-tested targets. Under the compatible policy, if neither matches, it can offer
an edition whose primary target is exactly `0.36.0`. The check reports `cpu-base` (**CPU base
release**). The same rule applies to any stable vLLM `X.Y.Z+cpu` identified from environment
or package metadata. Other suffixes and engines have no such fallback. A conflict or an
unavailable pin blocks substitution.

**Activate** explicitly accepts the base edition for this launcher. Downloading it, having
a bundled copy, or previously selecting it for plain `0.36.0` does not attach it to the CPU
package. Offline selection and rollback also require explicit action. The suffix identifies
the version convention only. It cannot establish wheel provenance, supported features or
effective defaults. Controls continue to use the installed CLI catalog.

The installation and its pins retain `0.36.0+cpu`. **Exact targets only** hides base matches
without erasing the selection. After an upgrade, run **Check for updates** for the new
version. If no edition matches, the previous copy remains available in **Standalone reference**.
Existing protocol 1 editions need no changes.

### llama.cpp builds

For llama.cpp builds between tags, **Components** shows the actual build commit and
the [recorded base release](BUILD.md). If the compatible policy finds no match and
there is no pin or conflict, **Check for updates** can offer a standalone reference.
The selected repository must explicitly cover both the base tag and its full commit
in the primary target or a tested compatible entry. The check reports `base` and warns
that compatibility with the intermediate build is unverified.

When the base has no edition, or a newer tagged build has no match, the same check
can offer an `earlier` reference. The node looks for the highest lower build number
with a primary tag and full target commit matching the source commit. It stays within
the selected collection. The number orders suggestions and makes no claim about
ancestry or runtime behavior. Conflicting targets, pins and exact-only policy
prevent this fallback. The ordinary **Activate** action rejects both kinds of
reference. Choose **Download for reading** and **Open standalone reference**.
The repository protocol remains 1.

## Compare local help

In **Engines → Components → llama.cpp**, expand **Compare local help** on a
launcher. Choose an edition already on this node and select **Compare with build**.
This refreshes the argument catalog by running the selected binary with `--help`.
It leaves the active edition and engine checkout in place. The report separates
three questions.

- Does the publisher cover this build through the primary target or a tested target?
- Does the normalized generated help block at the build commit match the edition?
  The [build record](BUILD.md) also counts table rows without a matching parser flag.
  For a missing record, Arriero can resolve a unique commit prefix in the configured
  local repository and read the two Git objects there. The checkout can be at a
  different revision. A dirty build, unavailable objects or ambiguous prefix leave
  the source comparison unknown. The node never fetches missing objects for this check.
- What does this binary expose? Arriero compares option spellings including aliases,
  value hints, help text, declared defaults, listed choices and environment bindings.
  The report lists additional, absent and changed options. A conditional option can
  be absent and unlisted choices can still exist at runtime. Registry-only rows,
  preset keys and fallback catalogs supply no CLI evidence.

**Use local reference** is an explicit exception for an earlier or base edition.
It requires a clean verified Arriero build, compatible policy, no applicable pin,
a matching block, zero missing parser rows and a complete CLI match. A binary version
probe alone cannot qualify. With a configured origin only the downloaded proposal
from the current repository check qualifies. Local-only installations can compare and
choose a previously downloaded reference offline. A paused repository
cannot authorize new local use. Confirm the launcher and edition to repeat the
comparison and save the choice. The resulting label is **Locally compared**.
Runtime behavior, effective defaults and hardware support remain unverified.

The node saves a digest over the comparison method, installation identity including
the runtime fingerprint, edition ID and actual CLI output hash. It keeps this digest
separate from the selection and the publisher manifest. A restart needs no engine
checkout. A different build, a changed CLI hash on refresh or a missing current
catalog prevents attachment. Rollback rechecks local approvals. Normal publisher
matches retain priority. Neither comparison nor approval adds a compatibility claim
to another installation or changes controls, presets or memory estimates.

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

## Repository protocol

One collection has one engine family, publisher and language. Different publishers can
cover the same language. A mirror serves the same collection at another URL. To move a
source, inspect the mirror and accept the replacement for the same ID. Existing pins
and tag bindings follow that ID. A repository that changes its description requires
a new review. Removing it from the list retains downloaded copies and their provenance.
Turn off **Updates** for a repository to keep its URL, articles and pins while pausing checks.
Pausing the default clears it. Choose another enabled repository to continue checking for updates
or keep **Local editions only** to stop checks for the whole engine family.

The initial public Russian collections are [llama.cpp](https://github.com/hewabive/llama-cpp-help-ru),
[vLLM](https://github.com/hewabive/vllm-help-ru) and [SGLang](https://github.com/hewabive/sglang-help-ru).
Other publishers can use any trusted Git host. The installer reads `series.json` and `index.json`
from the same commit on `refs/heads/main`. An example descriptor follows.

```json
{
  "schema": 1,
  "protocol": 1,
  "id": "hewabive/vllm-help-ru",
  "component": "vllm",
  "locale": "ru",
  "publisher": "hewabive",
  "title": "vLLM · Инженерная справка"
}
```

| Field | Meaning |
| --- | --- |
| `series.protocol` | Major version of the repository layout and discovery rules. The current client supports 1. |
| `schema` | Version of the individual document, independently checked for descriptor, index and package. |
| `manifest.reader` | Required package reader. Unsupported editions are excluded from proposals. |
| `manifest.target` | Engine version and/or source commit, with kernel constraints where relevant. |
| `manifest.revision` | Editorial revision within one collection and target. |

A descriptor is a regular UTF-8 JSON file of at most 16 KiB. Its stable ID is independent
of the location. `locale` is a language tag such as `ru`, `en` or `pt-BR`. A missing descriptor
denotes a legacy source with unknown language and URL-scoped identity. An invalid descriptor,
wrong engine or unknown protocol stops the check and leaves the active edition intact.
The origin must be trusted independently of any publisher name the descriptor claims.

Edition IDs remain content-based. The descriptor is outside the package and changing the
transport preserves existing tags, IDs and links. New translations should start with their
own collection ID, empty index and independent release tags. The reader never compares
revisions between collections. Help text comes from the selected article's `doc.summary`.
The original engine help remains separate. Article navigation stays within one edition.

## Git publication

Each component has its own optional [source settings](CONFIG_FILES.md#engine-helpjson).
The publisher commits each complete edition at the repository root in the directory format above,
then tags that commit as `help/<id>`. Both lightweight and annotated tags work. The publisher
writes `index.json` on `refs/heads/main` with `schema` set to 1 and a `releases` array. Each entry
contains the edition ID, the full manifest and the 40-character package commit. A correction gets
a new editorial revision, ID and tag. Keep old tags available for older installations.

The Russian publishers also keep `edition/<version>/r<revision>` tags for
[editorial work](ARGUMENT_HELP_WORKFLOW.md#maintaining-an-edition). Each points to the
authoring commit with the corresponding `content/` tree. The publisher checks these trees
against the immutable packages. Arriero reads only the descriptor, release index and
`help/<id>` packages. Offline distribution omits editorial tags and authoring history.

Configure a trusted origin. The node compares the advertised tag with the index, remembers the
first observed mapping for that collection and edition, then verifies the fetched commit again.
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
Protocol 1 exports also carry `series.json` on `main`. Check it with `git -C vllm.git show main:series.json`.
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

- POST `/:component/inspect` takes `{ "origin": "<trusted URL>" }` and returns the validated
  origin and series descriptor or a null series for legacy repositories. It leaves settings unchanged.
- GET `/:component/installations` lists identities, last check times, current proposals and
  per-installation status. The `expected` value guards local selection changes against stale previews.
- GET `/:component/transition` returns the [local preview](#preview-without-bundled-help).
  To verify the reviewed default, POST to the same path with `revision` from the report and
  `bundled` set to its full `bundled.id`. A stale or ineligible request returns 412. The
  response distinguishes a verified local copy from a verified remote package. The report
  refers only to this node and component. Refresh it after making changes.
- GET `/:component/editions` lists local manifests and protection reasons. A legacy manifest appears only for a saved selection, rollback target or pin. DELETE
  `/:component/editions/:id` rechecks protection under the component lock and moves an unused
  local edition out of the reader's directory before deleting it.
- GET `/:component/latest` retrieves the latest job, including its phase log and cancellation state.
- POST `/compare` takes a llama-server `target`, `expected`, local `edition` ID and
  `review` ID or null. The response includes the comparison method, time, coverage,
  source evidence, CLI differences and a nullable `approval`. After operator confirmation,
  submit the same fields with `action` set to `reuse` and the returned non-null `approval`
  to POST `/jobs`. The job repeats the check and rejects stale inputs. The selected
  help context reports `observed` for local use.

1. Obtain `target` from the installed argument catalog. GET `/status` with its `kind`, `refId` and
   `fingerprint` as query parameters to read local state. This works offline.
2. POST `/jobs` with `action` set to `check` and the target. The optional `source` is a configured
   collection ID or legacy URL. Omit it to use the default repository. Review `result.check.release` and
   the match reason. An unresolved proposal has a null release. A successful check leaves all
   installed editions and selections untouched.
3. For an exact or compatible match use `action` set to `install` with the reviewed
   `target`, `edition` and `review` to combine download and activation. Cancellation or
   failure after publication can leave a verified copy on disk for a later activation.
   To keep these steps separate, POST `/jobs` with `action` set to `download`, the same `target`, `edition` from the proposed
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
  and `fingerprint`. Omit these parameters for the standalone controls. An explicit
  edition can be browsed even when it is incompatible. The UI marks unverified references.

Links preserve the node, target and edition across articles. An available old edition stays
readable after rollback. A removed edition, disabled target or changed fingerprint returns HTTP 410.
Refresh the installation catalog to obtain a current link.
