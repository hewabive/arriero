# Source repositories

arriero manages inference source checkouts independently from build and
runtime-engine installation. The first registered source is `llama-cpp`; the
same domain is intended for sources that are inspected for integration drift
even when arriero never builds them.

## Sync a development node

On **Engines → Sources**, select the node that holds the working trees. Opening
the page reads local state. **Check all** queries the configured origins of existing
checkouts without fetching objects or changing Git refs. It reports the remote tip,
the relationship to the local commit when known, and counts of new, local-only and
conflicting tags. A different commit may need a fetch before ancestry can be established.
**Sync all** updates the engine sources and registered publisher checkouts on this node.
It never clones missing repositories, builds engines, runs publisher scripts, publishes
changes or installs and activates help. Those are independent operations.

- **Add publisher** accepts a trusted Git origin and a directory name under
  `runtime/help-publishers/`. Choose an origin from Components or enter one
  independently. **Clone for development** stages a full clone with tags, checks
  its main branch and publishes the directory after validation. Use an authoring
  repository with history. A data-only mirror may lack editorial files.
- A valid local clone appears as **Unregistered**. Review the URL and identity,
  then **Register** to include it. The working tree must be a standalone Git root.
  Arriero checks the committed series descriptor, engine, protocol, index IDs and
  release tag bindings. Multiple languages and publishers can share one engine checkout.
  **Forget** removes only the registration. Linked maintenance worktrees under
  `worktrees/` are excluded.
- Publishers fetch history and tags and fast-forward a clean `main` only. An
  unpublished local tip stays in place. Resolve conflicting tags, changed origins,
  descriptor changes and divergent branches manually. Fetch can leave newly
  obtained Git objects and refs when validation prevents moving the branch.
  No automatic reset, stash, tag replacement or application-wide rollback occurs.
- Up to three independent operations run together. Leaving the page keeps them
  running. Cancel stops outstanding work. Completed changes remain. Inspect each
  result, including skipped rows. A skipped dirty tree needs operator attention.

### Interpret coverage

The report uses the newest supported primary release on the publisher's local
`main`, ordered by engine version and then editorial revision. Uncommitted edits
and unpublished maintenance branches do not change the baseline. Compare the
reported commit with the selected engine checkout. A dirty engine tree is
compared at its committed HEAD. The most recent fetched tag may differ from HEAD.

For llama.cpp the report compares the package's verified generated help block with
the selected engine commit and checks for rows absent from the parser. **Compare
installed CLI** explicitly runs the selected path-catalog binary's `--help`.
Even an identical generated table can omit real flags. This diagnostic grants
no approval to activate an edition. HTTP endpoint and RPC flag checks remain
available without any publisher. For vLLM and SGLang the report lists missing
stable primary releases from the first indexed version onward, including patch
releases on older lines. Check the publisher inventory for editorial decisions.
A matching tag alone cannot establish runtime compatibility.

### Batch API

Use the selected node's normal admin API. Start a job with `POST /api/source-batches`
and one JSON body from this table.

| Operation | Example body |
| --- | --- |
| Check existing repositories | `{"action":"check"}` |
| Sync existing repositories | `{"action":"sync"}` |
| Sync one engine | `{"action":"sync","sourceId":"llama-cpp"}` |
| Check one registered publisher | `{"action":"check","directory":"vllm-help-ru"}` |
| Clone and register | `{"action":"clone","component":"vllm","directory":"vllm-help-ru","origin":"https://github.com/hewabive/vllm-help-ru.git"}` |
| Register in place | `{"action":"register","component":"vllm","directory":"vllm-help-ru","origin":"git@github.com:hewabive/vllm-help-ru.git"}` |
| Remove registration | `{"action":"forget","directory":"vllm-help-ru","seriesId":"hewabive/vllm-help-ru"}` |

HTTP 202 returns the job. Poll `GET /api/source-batches/:id` until terminal.
Only one batch runs per node. Read `GET /api/source-batches/latest` after
navigation or `POST /api/source-batches/:id/cancel` with `{}` to stop the named
job. The last 16 jobs are kept in memory. After a restart recheck local state.
Use `GET /api/source-publishers` for registrations, discovery candidates and
local coverage. For a registered llama.cpp publisher send `directory`, the
reported `edition` ID and the launcher's `refId` to
`POST /api/source-publishers/compare` for a fresh CLI comparison.

## Managed and external checkouts

A fresh installation synthesizes this portable source specification:

```json
{
  "id": "llama-cpp",
  "adapter": "llama-cpp",
  "originUrl": "https://github.com/ggml-org/llama.cpp.git",
  "location": { "type": "managed" }
}
```

Managed checkouts live under `runtime/sources/` by default, so llama.cpp is
cloned to `runtime/sources/llama.cpp`. Set `ARRIERO_SOURCES_DIR` to move
all managed source checkouts without putting machine-specific absolute paths in
portable configuration.

An existing legacy or manually selected llama.cpp path is represented as an
`external` location and continues to work. The old implicit sibling checkout
(`../llama.cpp`) is adopted only when it actually exists; a fresh node uses the
managed location.

Source specifications are written to the `sourceRepositories` array in
`data/config/settings.json`. The adapter registry supplies display names,
default origins, managed directory names, checkout validation, and whether a
source has drift checks. Adding another inference source does not require
adding another build implementation.

Arriero manages vLLM and SGLang source repositories for [help development](ARGUMENT_HELP_WORKFLOW.md).
Both use stable release tags and have `driftSupported: false`. A presence check for
`vllm/engine/arg_utils.py` or `python/sglang/srt/server_args.py` identifies the checkout.
The help publisher owns [declaration extraction](ARGUMENT_SOURCE_EXTRACTION.md).
KTransformers uses its own package pair and has no source registration.

## Tracking policy

Each source definition declares how pull chooses the commit to check out:

- `branch` (llama.cpp) — fetch history and tags, then fast-forward the current
  branch tracking origin. A detached checkout keeps its selected commit.
- `stable-tag` (vLLM, SGLang) — pull fetches origin history and
  tags, resolves the newest stable release tag (PEP 440 ordering via
  `sources/stable-tag.ts`; pre-release and dev tags are ignored, `.postN` counts
  as stable) and checks it out detached. Package indexes can lag behind source tags.
  Clone performs the same checkout when no explicit branch is requested. A repository without any stable
  tag stays on its default branch after clone, and pull fails with a clear error
  instead of guessing. The policy follows the source definition, so it applies
  to managed and external locations alike.

The status payload carries `tracking`, and the Source Sync page marks
`stable-tag` repositories with a "Stable releases" badge; a detached checkout
shows no branch badge. For stable sources the tag badge requires a stable tag pointing
directly at the checked-out commit.

## Check stable releases

Choose **Check releases** in the vLLM or SGLang panel to read tags from the configured
origin, including a local mirror. This explicit operation uses `git ls-remote` without
fetching objects, moving local tags or checking out code. It also works before cloning.
Refreshing local status and opening the dashboard do not initiate a remote release check.

The result compares the exact local stable tag with the latest stable tag on that origin.
It includes the check time and both commits, resolving annotated tags to their targets.
A newer release, a matching checkout, a local version ahead of the origin, conflicting
commits, an untagged or missing checkout and an origin with no stable release are distinct
outcomes. A failed request leaves the release status unknown. Resolve an origin mismatch
before checking. **Sync** updates sources separately. An engine release says nothing
about which help edition an installed engine needs. After a refresh use the publisher's
`inventory` command to find gaps, including patches released on older lines.

## Clone and origin behavior

The Source Sync page can:

- clone a missing checkout at its configured managed or external location;
- override the default origin before cloning;
- change the `origin` remote of an existing checkout;
- pull the checkout forward per its tracking policy (branch fast-forward, or
  detached checkout of the newest stable release tag);
- show repository path, branch, commit, tag, and dirty state;
- run adapter-specific integration drift checks.

Clone accepts credential-free HTTPS, HTTP, SSH/SCP, and `file:` URLs (plain
HTTP serves local mirrors; the configuration Git repository still requires
SSH or HTTPS). Private repository credentials must come from an SSH agent or
Git credential helper.
Git commands disable terminal prompts and repository hooks, bound runtime and
output, and redact credentials from returned output.

Clone intentionally fetches the full repository history. It does not use a
shallow or filtered clone because Build exposes local branches and recent tags
for ref selection. Clone and pull start background source-operation jobs; both
Source Sync and Build show their phase, aggregate progress, elapsed time, live
bounded log, terminal result, and cancel action. Leaving either page does not
cancel the operation.

Clone is staged in a temporary sibling directory, validated, and atomically
renamed into place. An existing target is never overwritten. `llama-cpp`
mutations are refused while a llama.cpp build is running, and vice versa.
Staging directories (`.source-clone-*`) orphaned by an interrupted clone are
swept from every configured source parent directory at startup.
The latest job state is kept in API-process memory. A graceful API shutdown
cancels the active Git process; startup clears the previous job state and
sweeps an interrupted clone's staging directory.

## Refresh an engine checkout

For [help development](ARGUMENT_HELP_WORKFLOW.md#developer-setup), run the operation on
the node that holds the source checkout. In **Engines → Sources** (`#/source-sync`), locate
the engine, check the path and origin, then use **Clone** for a missing checkout or **Sync**
for an existing clean checkout. Wait for completion. Record the repository path shown by
Arriero. A publisher can read that same checkout at a different tag.

An agent with authorized admin access can use the equivalent [API](#api). Use the node's
configured base URL and existing authentication. All paths below are relative to
`/api/source-repositories/<id>` where the ID is `llama-cpp`, `vllm` or `sglang`.

1. Read `GET /status`. Check `data.spec.originUrl`, `data.repoPath` and `data.state`.
   For an existing checkout also check `data.originMatches`. A busy source needs time to
   finish. Investigate a dirty, invalid or failed checkout or an unexpected origin before
   attempting a refresh. Keep local changes and configuration intact.
2. For `missing`, submit `POST /clone` with JSON `{"branch":null}` to use the configured origin
   and tracking policy. For `ready` with a matching origin, submit `POST /pull` with JSON `{}`.
   These operations change the engine checkout. Use them when the task calls for a refresh.
3. HTTP 202 means the job started. Save `data.id`. Poll `GET /operation` while `data.status`
   is `running` and require the same job ID and a `succeeded` result. On `failed` or `canceled`,
   inspect the job error. HTTP 409 indicates competing work. If the job disappears or its ID
   changes, recheck status and the desired Git ref before deciding whether to retry.
4. Read `GET /status` again. Expect `ready`, a valid checkout and a matching origin. Use the
   returned `data.repoPath` on that node, including for an external location. Verify the
   requested release tag in that repository. A clean status or a successful job alone
   cannot establish which tags are available.

For llama.cpp a pull advances the tracked branch. For vLLM and SGLang a pull selects the
latest stable tag. See [tracking policy](#tracking-policy). Use Arriero for managed clone
and pull operations so build locks, cancellation and source settings remain effective.
Fetching engine sources does not update an installed engine, a publisher clone or a help selection.

## Repository identity

Because managed sources live inside the ignored `runtime/` directory, ordinary
Git discovery would otherwise walk upward and mistake the arriero
checkout for the inference source. Every source operation therefore requires:

1. `git rev-parse --show-toplevel` to succeed;
2. the real top-level path to equal the configured source path exactly;
3. adapter-specific marker validation (for llama.cpp, `CMakeLists.txt`).

A plain directory inside arriero is reported as `invalid`; pull and other
mutations are refused.

## Status and drift

Repository lifecycle state and integration drift are separate:

- repository: `missing`, `busy`, `ready`, `dirty`, `invalid`, or `error`;
- drift report: `unavailable`, `in-sync`, `drift`, or `error`.

Drift checks do not run until a checkout is a valid repository. Consequently a
missing checkout cannot be summarized as “Everything is in sync”, and a source
with no checks is not implicitly considered current.

## API

- `GET /api/source-repositories`
- `GET /api/source-repositories/:id/status`
- `GET /api/source-repositories/:id/operation`
- `GET /api/source-repositories/:id/drift`
- `POST /api/source-repositories/:id/check-release` (stable sources only, no body)
- `PUT /api/source-repositories/:id/settings`
- `POST /api/source-repositories/:id/clone`
- `POST /api/source-repositories/:id/pull`
- `POST /api/source-repositories/:id/operation/cancel`

Clone and pull return `202 Accepted` with a
`SourceRepositoryOperationJob`. Poll `operation` while its status is `running`;
the same payload contains current phase, progress, log lines, and terminal
error/output. Only one mutation may run for a source at a time.

The existing `/api/llama-source/*` endpoints remain as compatibility adapters
for llama argument-documentation consumers. Build reads the canonical source
repository status directly so it preserves `busy` and `activeOperation`.

Everything under `/api/source-repositories/*` and the compatibility adapters are
ordinary administrative `/api/*` routes behind `requireAdmin`; there is no extra
listener gate, so exposure is governed solely by whether admin auth is
configured. Repository status and drift reads run on the async Git runner so the
polled status endpoints do not block the event loop of the serving process.
