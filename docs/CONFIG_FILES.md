# Config file inventory

What each file under the portable config root holds and the identity rules that govern it. The
read/write mechanism (staging vs applied state, reload, quarantine, 409 conflicts) is
`docs/CONFIG_EDITING.md`; path placeholders are `docs/PORTABLE_PATHS.md`; the git layer is
`docs/CONFIG_GIT.md`.

Portable, hand-editable configuration lives in files, not the DB — the DB holds runtime state and
rebuildable caches (`docs/RUNTIME_LAYOUT.md`). One configurable root, `data/config/`
(`ARRIERO_CONFIG_DIR`). JSON files seed from the git-tracked repo-root `config/*.json` (not
`data/config/`); a malformed file is loudly quarantined, never silently defaulted; runtime-computed
defaults fill absent sections. Tracked config files carry **no timestamps** — provenance is
config-git commit history; `path-catalog.json` and `envs-state.json` are gitignored machine state and the
only files that keep `createdAt`/`updatedAt`.

## `engines/<id>.json` — managed server definitions

Each file describes one [OpenAI-compatible server](OPENAI_SERVER.md). The filename stem must
equal the definition id. The built-in `generic` id is reserved. Instances reference a definition via
`engineConfig.definitionId`. The executable stays in the node's path catalog. Reload validates
definitions and instance references together before replacing the applied configuration.

## `instances/<name>.json` — instance definitions

Store: `instances/config-files.ts` (file-per-instance + in-memory cache), CRUD in
`instances/repository.ts`. Body = `Instance` minus runtime `status`/`pid` (derived on read).
`binaryPath` is stored inline; the optional `binaryPathRefId` re-resolves against the path catalog
on read.

**Identity = `name`** (the filename, charset `^[A-Za-z0-9._-]+$`). There is no separate `id` —
`name` is the runtime key everywhere: `process_runs.instanceId`, the supervisor map, proxy endpoint
`instance:<name>` / `target.instanceId`, the `/api/instances/:id` param.

Renaming cascades (`instances/rename.ts`): proxy `instance:<name>` refs (target `endpointId`, model
`routeTo.endpoint`), local `rpcWorkers[].instanceName`, `process_runs`, memory assessments and
`runtime/slots/<name>` follow the new name. A live instance (open process run) refuses rename with
409, and remote `remote:<nodeId>:<name>` refs held by other nodes stay stale. The edit form
auto-suggests the new name on model change and offers checkbox renames of the referencing target
name / public `modelId` — only while the old value still equals its derived default
(`impliedInstanceModelId` in core, shared by `proxy/target-models.ts` and the form).

Deletion cleans up server-side (`instances/delete-cleanup.ts`: local `rpcWorkers` refs, slots dir,
log files). The web delete dialog offers checkbox deletion of proxy records serving only this
instance — the dead closure over targets/pipelines/models from `web/src/ui/proxy/instance-refs.ts`,
shared with the rename panel; pipelines with other live targets survive and are surfaced as
warnings.

## `webapps/<name>.json` — managed web-UI definitions

Store: `webapps/config-files.ts` (file-per-webapp on the directory store), CRUD in
`webapps/repository.ts`. Body = `WebappConfigRecord`: kind, `envSpecId` (the managed environment
holding the app — a Python venv or a Node source build), host/port, `proxySourceId`, `autostart`,
and the kind-discriminated
`settings`. Tree validation checks each file's schema, the name/filename match, and that
`envSpecId` / `proxySourceId` resolve against `envs.json` / `proxy/sources.json`; per-file restore
works like any other portable kind. **Identity = `name`** (the filename, same charset as instances) — it keys
`webapp_runs.webappId`, the supervisor map and `runtime/webapps/<name>`. Rename is refused while a
run is active and cascades to runs, the `.secrets.json` key and the data directory. The rendered
process environment is never stored — it is rebuilt from this record on every start
(`docs/WEBAPPS.md`).

## `models.json` — model library

Store `hf/model-library.ts` (config-store id `model-library`, portable paths on), aggregate array
of `ModelLibraryEntry` records. Identity is `id` (uuidv7); entries are deduplicated by
`(repoId, destDir)`. `destDir: null` means the standard `<models dir>/<owner>/<repo>` location.

`revision`, `paths` and `pinnedFiles` describe the installation pin and saved selection. An empty
selection follows the repository without requiring a local download. `watchRevision` names the
branch to follow; `snapshot` is the separately accepted complete tree (revision, paths, sizes,
Git/LFS content hashes). Reviewing repository changes does not change the installation pin.
Local presence, last checks and errors are host state and are never written by update checks.

Legacy `{id, repoId, revision, paths, destDir}` entries remain readable with defaults for the new
fields. Floating legacy revisions must be explicitly pinned by saving a selection before library
downloads. Automatic download/import capture adds files only at the existing pinned revision;
a different revision leaves the saved pin and selection intact and logs the conflict.

`GET`/`POST /api/hf/library`, `DELETE /api/hf/library/:id` and
`POST /api/hf/library/:id/actions` expose the library; `GET /api/hf/snapshot?repo=&revision=` lists
the remote tree a repository dialog compares against.
Downloading a subset does not change the shared selection. Deleting installed files preserves
library entries unless `removeLibraryEntry` is explicitly requested. See `docs/HF_DOWNLOADS.md`
for selection, restoration and update semantics.

## `benchmark/prompts.json` — custom benchmark prompts

Store `benchmark/custom-prompts.ts` (config-store id `benchmark:prompts`), aggregate array of
`BenchmarkPrompt` records, **identity = `id`**. Validated and restorable like every portable kind;
details in `docs/BENCHMARK.md`.

## `presets/<name>.ini` — `--models-preset` files

The `presets` domain reads/parses and writes **raw INI verbatim**, atomically, with an mtime
conflict check — the only config file `llama-server` also edits, so it is exempt from the staged
model. The web editor is a plain INI textarea with structural checks only (`presets/validate.ts`).
Identity = filename; instances link a preset through the `--models-preset` arg, resolved at launch.
A router instance (preset, no `--model`) is launchable and observable but is **not** a per-model
proxy target.

## `envs.json` — Python environment specs

Store: `envs/repository.ts` (aggregate array + in-memory cache), CRUD through the
Environments domain (`docs/ENVIRONMENTS.md`). Each spec is host-independent intent:
engine, exact version, runtime variant, Python request, install source. **Identity =
`id`** (uuidv7), and it is load-bearing: the runtime directory
`<envsDir>/<engine>-<version>-<first 12 alnum of id>` and the generated path-catalog
entry name derive from it — which is what makes a cloned spec rebuild at the
byte-identical path on another host. Wheel `file:` URLs are stored verbatim and are a
host-local requirement (identical path or shared mount on every host). The
machine-local companion `envs-state.json` (same repository, gitignored) maps spec ids
to their generated path-catalog entry ids and keeps the local timestamps; it is
reconciled on listing, pruned at boot, and a dangling or absent entry self-heals.

## `settings.json` — host-wide settings sections

Sections `modelScan` / `sourceRepositories` / `sourcePublishers` / `build` / `environments` / `registries` / `downloads`
/ `logs` (`settings/store.ts`). The `logs` section is the retention policy for `runtime/logs/`
(`docs/LOG_RETENTION.md`). Portable source specs store adapter, origin and location policy; managed
paths derive from `config.sourcesDir`. Optional [publisher registrations](SOURCE_REPOSITORIES.md#sync-a-development-node) store a directory name, Git origin and expected series descriptor. A node without a matching checkout skips it during sync. The `build` section holds host-independent intent only —
the physical-host knobs `native` and `parallelJobs` live in the machine-local `machine.json`
(`docs/BUILD.md`), and the file schema strips them if a legacy or foreign tree reintroduces them. `registries.npmRegistryUrl` is the host-wide npm registry
(`GET/PUT /api/registries`), applied as `npm ci --registry` in the llama.cpp `ui-install` build step
— the npm analog of the environments PyPI index, meant for any future npm-based build.
`defaultBinaryPath()` (`arguments/catalog.ts`) is exposed at `GET /api/build/default-binary` and
pre-selects the binary in the New-instance modal.
`downloads.modelDirectoryId` references the machine-local `models-dir` path-catalog entry used as
the default HuggingFace download root; `null` falls back to `modelScan.directory`.

## `engine-help.json`

Optional [engineering help](ENGINE_HELP_EDITIONS.md) settings keyed by `llama.cpp`, `vllm` or
`sglang`. An omitted component uses the values shown here.

```json
{
  "vllm": { "origin": null, "enabled": true, "policy": "compatible", "pins": [] }
}
```

Set `origin` to an HTTPS or SSH Git URL without secrets, an SSH `user@host:path` or a local
`file:///` URL. Local mirror paths must exist on each consuming node. A null origin allows
offline use. Disabling a component hides its articles across installations and preserves their
selections. The `exact` policy requires a primary target match. The `compatible` policy also
accepts explicitly covered targets. Each pin supplies `distribution`, either `version` or a
full `commit`, and the desired `edition` ID. Pins constrain proposals, activation and rollback.
Editing pins never switches an active installation automatically. The `sglang` source can cover
both `sglang` and `sglang-kt`. Each node keeps its own downloads, checks and selections.

The optional `repositories` list holds up to 32 reviewed `{ origin, series, enabled? }` entries per engine.
Use the descriptor returned by [repository inspection](ENGINE_HELP_EDITIONS.md#repository-protocol)
as `series`, or null for a legacy source. Collection IDs and URLs must each be unique. With a list,
`origin` selects an enabled repository or null for local-only operation. A repository defaults to
enabled. Set its `enabled` to false to pause its updates and keep local copies. Each repository pin uses
`source` to identify the collection by ID (legacy sources use the URL). Removed sources can retain
pins. The older single-origin format still works without rewriting the file on startup.
Selecting a different source for one check leaves the configured default unchanged.

## `argument-defaults.json` — default args in the New-instance form

`instance` is the llama-server list; `engines.<id>` (`vllm` / `sglang`) covers the Python engines.
`argumentDefaultsForKind` in core maps kind → section via the catalog-parser id, so the `sglang` and
`ktransformers` kinds deliberately share `engines.sglang`. Presets are edited as raw INI and carry
no arg defaults.

## `path-catalog.json` — named paths

`path-catalog/repository.ts`, in-memory array + atomic write-through. Kinds `binary` and
`models-dir`. Identity = `id` (uuidv7); `(kind, name)` is enforced unique in code. `binary` entries
are referenced by `binaryPathRefId` on instances; `models-dir` entries are extra GGUF scan roots.
Not seeded from repo-root and not git-tracked — machine state, since build completion and the env
reconciler rewrite it.

## `resources.json` — memory pools

`resources/repository.ts`, kinds `gpu` / `host`. The file holds **declarations**: identity,
`reservedBytes` intent, and `capacityBytes` only for manual pools — an `autoCapacity` pool stores
`null` and resolves its effective capacity from detected hardware at read time, which keeps the
tracked file host-neutral for a shared origin. `budget = capacityBytes − reservedBytes`; instances
declare a per-pool `memory` draw. The pure ledger `buildResourceLedger` / `checkDrawAdmission` in
core is shared by manual-start admission and the proxy eviction planner. Scaffolded from detected
hardware on first run; a GPU detected later joins only through the explicit "Declare pool" action
(`POST /api/resources/pools`) — runtime never writes this file on its own. A gpu pool whose device
disappeared gets a derived (never persisted) `orphaned` flag, contributes zero budget, and is
deletable via API/UI only while orphaned and unreferenced. See `docs/RESOURCE_MANAGEMENT.md`.

## `proxy/{targets,models,pipelines,endpoints,sources,settings}.json`

Low-level store `proxy/config-files.ts`; CRUD in `proxy/repository.ts`, `proxy/endpoints.ts`,
`proxy/sources.ts`, `proxy/settings.ts`. Aggregate-per-type arrays, except `settings.json` which is a
single object (`allowAnonymous`, the `anonymousBlockedMessage` / `unknownKeyBlockedMessage` rejection
texts, `filesEndpointId` — the default Files API endpoint, `streamIdleTimeoutMs`, the trace-history `traceRetentionDays` — `docs/LOG_RETENTION.md`, the tool-continuation hold `continuationHoldMs` — `docs/API_PROXY_FOUNDATION.md`). In-memory cache + write-through; external edits apply on restart.

API keys live in `config/.secrets.json` (gitignored), never in `endpoints.json`; env-var auth stays
preferred. `sources` = request labeling plus an optional auth gate: an inbound
`Authorization: Bearer` / `x-api-key` is resolved (`resolveApiProxyRequestSource`) to stamp
`trace.sourceId` / `sourceName`. A disabled source's key is always rejected `423` with its
`blockedMessage`; with `allowAnonymous:false` unknown or missing keys get `423` too, with the
settings-level rejection texts. The gate
(`apiProxyRequestGate`) runs pre-body-read in `proxy/protocol-endpoint.ts` and on `GET /v1/models`,
shaped per facade by the adapter `authError` (`docs/API_PROXY_FOUNDATION.md` § Request sources).
Default `allowAnonymous:true` keeps labeling-only passthrough. Source keys live in `.secrets.json`
keyed `source:<id>`; webapp session secrets live there too, keyed `webapp:<name>`
(`docs/WEBAPPS.md`).
