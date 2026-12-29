# Self-update (UI "Update" button)

`arriero` can update itself from the web UI: pull the latest revision,
reinstall, rebuild, and restart — without a shell. This is the per-node
foundation for fleet-wide updates across the node architecture (see
`docs/FEDERATION.md`).

## First upgrade to versioned engineering help

The Update button works from `e48a0b57` to a release containing the compatibility
headers and both Python extracts. That running build reloads llama.cpp launch controls
from Markdown every five seconds, including during install and build. The transition
tree keeps all 259 original llama.cpp files, both Python declaration extracts and
their articles in place.
The first pull can skip intermediate commits. Check the destination tree, since Git
checks out only the final revision on a fast-forward.

Changing only the body of an article can break this upgrade. During a fast-forward
or rollback Git can remove a file before writing its replacement. A concurrent
registry refresh can fail or cache an incomplete set of arguments. Checking the
headers after checkout cannot detect this race. The full `args:docs:quality` check
compares article names and contents and both extracts with the frozen release.
Make editorial changes in the [publisher checkout](ARGUMENT_HELP_WORKFLOW.md#developer-setup).
Keep the files unchanged while supporting a direct pull from an article-based manager.
Retiring the reader in a future release does not by itself make these files safe to delete.

After restart, `llama-registry.json` supplies runtime metadata. The bundled reader
removes the legacy fields in memory before computing the edition ID. Downloaded
editions are validated against their unmodified bytes.

The update job operates on the parent checkout. Git ignores `runtime/`, including
authoring clones under `runtime/help-publishers/` and installed editions under
`runtime/engine-help/`. Neither a fast-forward nor the job's reset of tracked files
updates those repositories or switches a help selection. The next boot reuses the
same data, config and runtime paths. A restart can interrupt an in-progress help
download. Retry the check and download after startup. The node cleans abandoned
staging directories and keeps the previous selection.

### Upgrading across an incompatible tree

If the running build still reads article headers and the target omits them or the
extracts, use a staged upgrade. For example, the intermediate development tree
`a9fcde46` lacks the headers. Without these fields, `--ctx-size` can lose `-c`
and become a string before restart. Older installations with unknown compatibility
can use this procedure too.

1. Record the running revision, service working directory, environment and absolute
   [state paths](RUNTIME_LAYOUT.md). Prepare a separate checkout of the reviewed revision
   and run `pnpm install --frozen-lockfile` and `pnpm build` there. With a complete local
   dependency cache, add `--offline` to the install command.
2. Drain traffic and stop the old manager before starting the new one. Point the supervisor
   at the prepared checkout. Keep the node's existing `ARRIERO_DATA_DIR`, `ARRIERO_CONFIG_DIR`
   and `ARRIERO_RUNTIME_DIR` as absolute paths, including any individually overridden paths.
   Preserve the service environment and secrets. On builds supporting
   [separate installation paths](RUNTIME_LAYOUT.md), set `ARRIERO_INSTALLATION_DIR` in
   the supervisor to the directory containing the original `.env`. Older builds read
   bundled content relative to `ARRIERO_HOME` and need it to resolve to the new
   application tree. Run only one manager against the node's state at a time.
3. Verify the running revision, existing installations and argument controls. Follow the
   [offline help procedure](ENGINE_HELP_EDITIONS.md#offline-import) for disconnected nodes.
   For an application rollback, stop the new process and restore the previous service
   configuration and complete checkout, including its bundled articles and extracts.

If reusing a single directory, stop the old manager **before** moving the checkout and
keep it stopped through install and build. The usual in-place update path below applies
once the running build uses the separate `llama-registry.json`. Verify the running
revision after restart. A newer checkout alone does not complete the handover.

## Pinned updates and manual adoption

The initial `update-route.json` uses envelope 1, the stable line and compatibility epoch 1. An ordinary release keeps `enter` equal to `leave`. A mandatory step advances one epoch. Its successors name that exact earlier commit in `previous`. `needs` and `ships` are update reader levels. `writes: state` requests a separately backed-up transition. Ordinary updates retain the host's existing compatible startup migrations.

- `pnpm update:plan` fetches the configured upstream and prints full commits without changing the checkout. `POST /api/update/plan` computes the route on the owning node. Unknown formats, incomplete history, stale sources and incompatible readers fail closed. The planner requires a full Git checkout and SHA-1 object IDs.
- `POST /api/update/operations` takes `from`, `target`, `boot` and `restart`. The UI submits the observed source, upstream and boot ID. A subsequent fetch must resolve to the same commit. The job then merges that exact commit. The older start endpoint resolves a new target on the server. Only direct, compatible releases are executable by this in-place updater. Longer routes and state transitions stop before the merge and identify the next required release. Use [managed activation](#managed-activation) for these transitions. Test each proposed bridge against its supported source data and rehearse recovery before publication.
- The compiled API reads `apps/api/dist/update-build.json`. Before initializing storage it checks `data/.update-state.json`. Epoch 1 accepts existing supported installations without a receipt. Unrecognized receipts or unsupported state transitions stop startup. An eligible boot writes a local receipt with the commit, reader, epoch and filesystem identity. A new `bootId` and `confirmedCommit` matching the exact target confirm a supervised update. Filesystem identity cannot detect all in-place restores. Recheck migrated data after restoring backups.
- On the committed adoption build, run `pnpm update:verify --initial`. Before releasing each successor run `pnpm update:verify PREVIOUS_SHA INITIAL_SHA` against the last promoted commit and the initial compatible baseline. Verification checks the root install and build guards and rejects tracked `data/`, `runtime/`, `.env`, `node_modules/` and API or web distribution directories. Review custom storage locations separately. Preserve the adoption release, its full SHA, toolchain, locked dependencies and offline inputs.
- A release tag alone cannot intercept old clients. Keep the guard as `pnpm:devPreinstall` and the first build command. Both run after Git has already changed the working tree. Never place tracked files over operator state or remove files still read during a supported legacy pull. New updater and adoption merges also pass `--no-overwrite-ignore` to Git.

### Restored state

When a receipt exists, missing database or configuration paths block startup before any attempt to recreate them. A different build also refuses to open storage whose filesystem identity has changed. Verify the complete backup, original paths and expected formats first. For a supported epoch 1 restore or a deliberate configuration directory replacement, restart the same compiled release recorded in the receipt to revalidate the installation before updating. A file restored in place can retain its identity. Always verify the actual contents independently.

### Adopting an old checkout

Use a trusted, published adoption tag and its independently reviewed full commit. This procedure creates no tag. From the existing clean repository root, set `ADOPTION_TAG` and `ADOPTION_SHA` from the release instructions. Fetching keeps the working tree in place.

```sh
set -eu
: "${ADOPTION_TAG:?missing adoption tag}"
: "${ADOPTION_SHA:?missing reviewed commit}"
git fetch origin
git fetch --no-tags origin "refs/tags/$ADOPTION_TAG"
test "$(git rev-parse --verify 'FETCH_HEAD^{commit}')" = "$ADOPTION_SHA"
helper=$(mktemp --suffix=.mjs)
git show "$ADOPTION_SHA:scripts/bootstrap-update.mjs" > "$helper"
node "$helper" "$ADOPTION_SHA" --plan
```

`--plan` checks Git only. Record the actual running build, branch and upstream, supervisor, working directory, service account, effective paths and overrides, and Node and pnpm versions. Resolve any mismatch between the running build and HEAD before proceeding. Keep secrets out of the inventory.

Stop the service and every writer, including external jobs. Verify a recoverable backup of the complete old application, SQLite, configuration, environment and all external state paths. From the checkout root use the service account and its environment. Supply absolute paths for overrides normally resolved from a different working directory. With the reviewed helper and Node 24, run the inspection before installing any packages.

```sh
node "$helper" "$ADOPTION_SHA" --inspect-stopped
```

Compare the reported database and directories with the inventory. Inspection runs code from the trusted adoption commit. It expects existing data and configuration directories, a single database and no prior update receipt or managed marker. It reads SQLite in immutable mode and runs a quick check. If a WAL or rollback journal contains data, keep all files together and use the original supported release to recover and close the database cleanly before retrying. Never delete journal files. The Linux directory lock only covers cooperating writers.

Arriero accepts one `arriero.db` or `llama-manager.db` with `user_version = 0` and the required `process_runs` and `model_cache` columns. The old package name `llama-manager` and its `LLAMA_MANAGER_` paths are recognized. The historical test uses the schema at `725a3854` and follows a run record across the database rename and two starts. Check the actual configuration against [the migration registry](MIGRATIONS.md).

The startup guard checks existing storage before migration even on an ordinary start after an old updater has already advanced Git. New installations can still initialize empty storage. A passing check covers known database and file risks only. Rehearse the full upgrade on a private copy to verify configuration, external data and service health. Keep all writers stopped. The following command repeats inspection and checks for storage changes before advancing Git.

```sh
node "$helper" "$ADOPTION_SHA" --apply-stopped
```

This advances the current branch only to the selected commit and builds it with a frozen lockfile. Start that service and verify the result before the next update. If the old update already moved beyond the pinned commit, or any check fails, stop and inspect the checkout and actual data. Use a separate staged checkout for recovery. Never downgrade a database by resetting code.

## Preparing a release without switching

Preparation is an optional operation on a clean, compiled Arriero checkout. It builds the whole route in separate directories while the service stays online. On a conventional installation the Update button still runs the in-place path below. On a [managed installation](#managed-activation) use the installed launcher for all subsequent preparations and activations.

1. Run `pnpm update:plan` and review the full target SHA and each intervening release. For disconnected use, populate the local upstream tracking ref, all route commits and the pnpm store ahead of time.
2. Run `node scripts/prepare-update.mjs TARGET_SHA --offline` in the current release, or use `pnpm update:prepare TARGET_SHA --offline` on an installed workspace. Omit `--offline` to allow dependency downloads. The command uses the already fetched upstream. The native Node command also avoids any package-manager setup in the serving workspace. Interrupt with Ctrl+C to cancel.
3. Check the returned directory and its `prepared.json`. Keep sufficient space for a checkout, independent dependencies and build output for each step. The directory is under `$XDG_STATE_HOME/arriero/updates/<checkout-key>/<target>/`, defaulting to `~/.local/state` for the state base. Each commit has its own shallow Git repository. The local record includes the route, Node, pnpm, platform and fingerprints of the release files. Never start a prepared API directly.

The authenticated API accepts `POST /api/update/preparations` with the `from`, `target` and `boot` returned by `POST /api/update/plan`, plus an optional boolean `offline`. Poll `GET /api/update/preparations/:id` or request cancellation with `POST /api/update/preparations/:id/cancel`. API updates and restarts are blocked while preparation runs. The CLI and API reserve a target directory exclusively. Avoid concurrent maintenance by other processes. Job status is in memory. An interrupted process can leave a directory behind. Check for surviving workers and inspect the exact directory before moving it aside. Repeated requests never overwrite existing artifacts.

The installer uses frozen inputs and copies packages from the pnpm store under `$XDG_DATA_HOME/pnpm/store` (default `~/.local/share/pnpm/store`). Builds receive a private home and temporary directory with a minimal environment. Smoke checks verify the API and web outputs, both commit stamps, API syntax and a SQLite query in memory. Preparation runs trusted release scripts as the service account. It provides filesystem separation without an OS sandbox. The offline option restricts package retrieval. Independent lifecycle scripts can still access the network or files available to that account. Use only reviewed application commits.

## Offline transfer

Use a trusted checkout on a connected builder and the original full checkout on the receiving machine. Both need Git, Linux, the same CPU architecture, glibc version, Node 24+ and a matching preinstalled pnpm 11 executable. The transport uses pnpm's v11 store layout. The kit contains the target's reachable Git history and a fresh package cache, including native dependencies and pnpm's lockfile verification records. Provision the toolchain, application data and any external resources separately.

On the builder, set `from` to the full commit of the confirmed active release, or to the reviewed compatible adoption commit for a legacy installation. Set `target` to the reviewed full destination commit. Use the same commit twice to deliver only the adoption build. Choose an unused absolute path outside the checkout for `kit`.

```sh
node scripts/offline-update.mjs export "$from" "$target" "$kit"
```

Export performs frozen installs for the starting commit, each mandatory intermediate release and the target. It uses private checkouts and a new store. Allow space for the history, working trees, package store and a second copy during transfer. Transport the directory with executable bits preserved. Supply the printed `sha256`, application and approved commit list through an independent trusted channel. Anyone able to replace both the kit and its digest can supply executable code.

On the receiver, run as the service account from the original clean checkout. Set `tool` to the absolute path of a trusted `scripts/offline-update.mjs` in a checkout that includes this feature. Keep its adjacent source tree available, including `apps/api/src/update/release.ts`. This also works from an older installation that lacks the tool. Set `kit` to the transferred directory and `cache` to a new private absolute path outside both the checkout and kit.

```sh
node "$tool" verify "$kit" "$sha256"
```

Compare the printed route and platform with the approved values. Verification reads the bundle in a temporary repository without installing packages. Exclude other Git operations during import.

```sh
node "$tool" import "$kit" "$sha256" "$cache"
```

Import checks the digest again on the private copy, installs each release offline and opens SQLite in memory. Only after all checks succeed does it advance the configured remote-tracking ref by fast-forward. It leaves the local branch, working tree and running service in place. Inspect any partial directory after an interruption and retry with a new path. Use trusted releases throughout. Lifecycle scripts run as the caller. Enforce network isolation separately if required.

For an old installation, use the independently verified adoption commit as `ADOPTION_SHA`. The bundle carries the reviewed commits without tags. Replace the fetch and tag check in [manual adoption](#adopting-an-old-checkout) with the verified import. Extract the helper from that exact commit and inspect its plan.

```sh
helper=$(mktemp --suffix=.mjs)
git show "$ADOPTION_SHA:scripts/bootstrap-update.mjs" > "$helper" &&
  node "$helper" "$ADOPTION_SHA" --plan
```

Stop every writer, verify the complete backup and run the same `--inspect-stopped` check before applying the adoption build. The selected helper must support `--offline`.

```sh
XDG_DATA_HOME="$cache" XDG_CACHE_HOME="$cache" node "$helper" "$ADOPTION_SHA" --apply-stopped --offline
```

Confirm a successful boot before installing the launcher. For an existing managed installation that supports the imported cache, use these commands in place of the fetch and preparation below. Keep the original `XDG_STATE_HOME` and restrict cache overrides to these invocations.

```sh
test "$(git rev-parse --verify '@{u}')" = "$target" &&
  XDG_DATA_HOME="$cache" XDG_CACHE_HOME="$cache" node "$launcher" prepare "$target" --offline &&
  node "$launcher" plan "$target"
```

Review the plan before switching. Keep the kit and cache for recovery. A later network fetch can move the tracking ref again. Recheck the approved route before preparing a new update.

## Disk space checks

Run the launcher's `prepare` and `plan` commands while the service is still available. Check `space` in `prepared.json` for the initial estimate and in the plan for the remaining work. The plan prints its figures even on a shortfall and exits unsuccessfully. Free space on the named filesystem and repeat the check before stopping the service. Keep every active release, recovery directory and backup.

The estimate adds costs on the same device and checks available bytes for the service user. It checks free inodes when reported. Each device gets a margin of 16 MiB and 128 inodes. Each copied entry adds one allocation block beyond the file's logical size. Sparse files count at their full size. The estimate takes no credit for compression or copy-on-write.

- Preparation budgets two copies of the Git tree for source and Git objects, plus the active installation's dependencies and build output per release. Online preparation also budgets a package store copy per release. The launcher includes maintenance costs in this first check. Standalone preparation covers builds only. Each subsequent checkout rechecks the remaining estimate.
- Managed activation budgets one data and environment backup per remaining release, a temporary SQLite verification copy including WAL and shared memory, and one staged recovery copy beside the data directory. The data directory must be on the same filesystem as its parent for recovery renames. The launcher rechecks under lock at approval and around each backup. A shortage before the first step cancels activation. After a confirmed migration the service stays in maintenance until the remaining steps can proceed. Restore measures the verified backup before staging a fresh copy.
- In-place updates check the checkout and online pnpm store before merge. The manual adoption helper runs the space check from the reviewed adoption commit before merging it. Older helpers and manual Git commands cannot enforce these checks.

Estimates do not reserve space. Allow additional room for larger future dependencies, data growth during migrations, concurrent writes, quotas, offline transfers and any operator-managed backups. A launcher installed before this feature needs a separate reviewed upgrade. Keep `update-space.mjs` beside the installed launcher engine.

## Managed activation

This opt-in Linux deployment supports a direct update or a pinned sequence of up to 32 stable releases. The operator schedules one maintenance window. The launcher keeps the API offline across the mandatory intermediate releases and admits traffic only on the approved target. Ordinary startup migrations still run. Leave the existing unit in place if you need UI updates. A pull alone never installs the launcher.

### Install once

Use a dedicated full Git checkout with a tracking branch and a clean, trusted build. Use the same service account, Node executable, environment, paths and pnpm store throughout. The launcher needs `flock`, a local filesystem with directory locks and atomic rename, and the project Node version with built-in SQLite. Keep configuration inside the real data directory and runtime outside it. A backup rejects symlinks and special files in the data tree. Allow space for prepared builds, a complete backup and an additional recovery copy. Keep separate verified backups of the application, data, environment, runtime and external state.

1. Boot an ordinary, launcher-aware compiled release normally and check that `GET /api/version` reports its SHA in `confirmedCommit`. Check service overrides before replacing the unit. The installer regenerates the user unit and starts it.
2. Drain traffic, stop the existing service and stop every other writer. Include manual API processes, workers and scheduled jobs. Directory locks coordinate launcher instances and their API children. Independent tools and older clients can bypass them.
3. From the original checkout run the commands below. Save the printed absolute path to `launcher.mjs` as the shell variable `launcher`. The installer also records its directory in `.arriero-launcher.json` at the installation root.

```bash
./scripts/install-service.sh --launcher
launcher="$(node -p "require('./.arriero-launcher.json').control")/launcher.mjs"
node "$launcher" status
```

The stable copy, installation binding, journal and private backups live in `$XDG_STATE_HOME/arriero/launchers/<checkout-key>/` with the same fallback as preparation. The original checkout remains the working directory and Git source. Keep its HEAD and all release assets intact. Fetch objects there without pulling or rebuilding. Keep the active and previous preparation directories. The standard service installer, direct manager startup and `pnpm update:run` refuse a marked installation. Uninstalling the unit leaves the marker, selected release and recovery files intact. Reinstall with the same launcher and state location after resolving pending work. Upgrading the launcher itself requires a separate review.

### Prepare and switch

From the original checkout fetch your configured remote, or supply a complete offline mirror and store. Review the trusted upstream commit and the route before allowing any release scripts to run. Local fingerprints detect changed files and do not authenticate a publisher.

```bash
git fetch origin
target="$(git rev-parse --verify '@{u}')"
git show --no-patch "$target"
node "$launcher" prepare "$target" --offline
node "$launcher" plan "$target"
```

Omit `--offline` to allow dependency retrieval. A successful preparation leaves the API running. The launcher’s `plan` command validates prepared files against the current installation and prints each exact commit, input and output epochs, reader requirements and number of backups. Budget for a full copy per step, including the target. Keep every release and its dependencies available through recovery.

If `requiresMigrationApproval` is true, review the migration and recovery procedure for **every** step. Only after approval, replace the activation command below with `node "$launcher" activate "$target" --allow-migrations`. The plain command refuses an epoch transition or `writes: state`. Stop routing traffic and finish independent writes before draining. **Stop on any command failure.**

```bash
node "$launcher" drain 60 && systemctl --user stop arriero.service
node "$launcher" activate "$target"
systemctl --user start arriero.service
node "$launcher" status
```

`drain [seconds]` defaults to 60 seconds and accepts 1–3600. It contacts only the current confirmed boot through a Unix socket in the private launcher directory. The API returns 503 with `Retry-After` to new requests and waits for existing handlers and response transfers. A busy timeout requests automatic resumption and exits with an error. No signal is sent to stop the service. Success keeps admission closed until the service stops or you run `node "$launcher" resume`. If the stop fails or the reply is lost, resume explicitly and verify service health before retrying. A restart clears this state. Drain again after a new boot.

Arriero waits for proxy requests and stream sessions, registered jobs, download checks, model scans, webapp autostart, scheduled maintenance passes and package installations. Downloads already running can finish. Queued downloads and new maintenance passes wait. Passive metrics and instance event streams can stay open until service shutdown. This command leaves engine ownership and the configured shutdown policy unchanged.

Installation also binds `data/.arriero-launcher.json` to the control directory. A different checkout using this version refuses direct startup on marked data. Ordinary Linux processes with `flock` on PATH share a data directory lock. Adoption and activation need exclusive access. This protection is cooperative. Stop older binaries, external tools, independent workers and other writers separately. Keep the service account's control directory private and Linux `/proc/self/fd` accessible. Older supervisors or releases without drain support require the manual procedure of closing traffic, checking idle workers and stopping the service before activation.

Activation queues the reviewed route and prints the operation ID. Journal schema 2 binds the installation to the filesystem identities of the data directory, configuration directory and SQLite database. The launcher verifies the full route before the first migration and checks each build again before use. Before **each step** it copies and verifies the data tree and any installation `.env`, then runs SQLite `quick_check` on a separate copy including the WAL. The backup excludes runtime and external paths.

Wait for `phase: ready`, `outcome: completed`, `active.commit` equal to the target and no error. Match the recorded `bootId` and target with the running API's `bootId` and `confirmedCommit`. A journal can identify the last confirmed build even while the service is down.

### Intermediate releases

The launcher starts the compiled `update/maintenance.js` entry for an epoch change or declared state conversion. This entry uses migration protocol 2 over a private IPC channel. It checks the previous receipt and storage, initializes SQLite and configuration, executes the [migration registry](MIGRATIONS.md), normalizes and reloads configuration, checks the database and closes it. It never starts HTTP, the proxy, engine reconciliation or application workers. Keep conversions idempotent, check their postconditions and confine writes to backed-up storage.

The launcher requires an exact operation, zero-based step, attempt, commit, fresh boot ID, output epoch and reader, followed by a clean process exit within five minutes. It then writes the new receipt, syncs the data, records a digest and advances the journal. The next step requires unchanged data. The `completed` entries identify past commits and their backup IDs. For example, if the first bridge succeeds and the second fails, `active` identifies the first bridge, `pending` the second, and `target` the final requested commit.

Only the final target starts the serving entry point. Even a target that performs a migration needs a separate serving boot. Once listening, it returns HTTP 503 until the launcher verifies the protocol 1 startup message, attempt, build, fresh boot ID and storage receipt and durably records the selection. Serving startup has a 60-second deadline.

### Retiring a migration

Keep a converter in every release that still accepts the old input directly. To retire it from later builds, publish a mandatory bridge containing the converter and the checks that prove its output, advance the epoch and preserve the bridge commit and build inputs on supported mirrors. A same-epoch release with `writes: state` can be skipped by a later update. Only an epoch change forces the planner through that commit.

Before removing the converter, rehearse the oldest supported data through the bridge to a target without that converter. Exercise restoration after the next step fails. Account for offline nodes, old backups and operators importing older configuration independently of the database. Legacy updaters need a compatible adoption release and a documented route to it. Review what their existing upstream will return before moving it to an incompatible build.

### Recover a stopped installation

Inspect `node "$launcher" status` and `journalctl --user -u arriero.service`. The launcher writes the journal by atomic replacement and syncs it before starting a candidate. An unsafe launch exits with status 78, which prevents a systemd retry loop.

| Journal phase | Action |
| --- | --- |
| `queued` | The next service start will attempt the approved commit. |
| `backing-up` | The next start abandons an interrupted backup. Before the first step it cancels the update and starts the verified prior release. After a confirmed bridge it stops in `between`. |
| `between` | A confirmed bridge has finished. Keep other writers stopped. Check any error and the next build. A start resumes at the next step after verifying the last checkpoint. Investigate changed storage before continuing. |
| `migrating`, `starting` or `blocked` | The candidate may have changed storage. Automatic startup stops. Keep writers stopped, inspect the failure and verify the backup before explicitly restoring. |
| `restoring` | Resume the same restore operation. Never recreate a missing data directory by hand. |
| `ready` | Check the active commit, error and live API. For a failed restart of an already confirmed release, repair that installation before restarting. |

Use the current **operation ID** from the journal for both commands. Stop all writers and check the saved copy before restoring. `verify-backup` matches the failed step's data and saved environment against the journal without opening SQLite or changing the selection. Confirm the reported `backupId` and commit. For additional checks, copy the complete `backups/<backupId>/data` directory into a private scratch directory and inspect that copy. Opening the original database even read-only can create or change WAL and shared-memory files and invalidate the backup. Preserve the original files unchanged.

```bash
systemctl --user stop arriero.service
node "$launcher" verify-backup "$operation"
```

Stop on any error. Compare the original installation `.env` with the saved `environment` if present. Restore any changed environment separately and check external state before continuing.

```sh
node "$launcher" restore "$operation"
systemctl --user start arriero.service
node "$launcher" status
```

Restore verifies the backup and previous build, stages a fresh copy beside the data directory, rebinds the receipt to the copied files and records the pending renames. It retains the displaced data in `.arriero-recovery-failed-<operation>` beside the restored directory. Check the previous SHA, fresh boot ID and application data before reopening traffic. A crash during staging can leave an unused `.arriero-recovery-restore-*` directory. Inspect retained copies before any cleanup. If metadata is damaged or storage cannot be verified, keep the service stopped and recover from an independently verified backup. Never delete the journal or bypass the launcher to force a boot.

Restoration returns to the last confirmed release, which can be an intermediate build. The journal records `outcome: restored`. After fixing the cause, use `plan` on the original target to review the remaining steps in the same preparation directory and explicitly activate them in a new operation. Retain that directory while any of its builds is selected. An uncertain migration never retries automatically.

## In-place update

The `update` domain (`apps/api/src/update/`) runs the same steps as the
`update:run` script, as a tracked job with step-by-step progress and live logs
(modeled on the `build` domain):

```
snapshot and fetch → git-pull (merge --ff-only --no-overwrite-ignore <SHA>) → frozen install → build → restart
```

- **snapshot** fetches and pins the release. Cancellation is available until checkout begins.
  After a successful merge, a failed install or build can restore the previous source
  with `git reset --keep` if the branch, tip and clean status still match.
  Rebuild the restored revision and reinstall its dependencies before restarting.
- **restart** is reached only on a clean build. It first drains the proxy
  (new public requests get 503 + `Retry-After`, and non-resumable in-flight
  requests get up to `ARRIERO_UPDATE_DRAIN_TIMEOUT_MS` to finish —
  see `docs/STREAM_RESUME.md` for how resumable generations survive the
  restart), then self-`SIGTERM`s the process, reusing the normal graceful
  shutdown (the HTTP server closes; managed `llama-server` children are
  **not** stopped). The supervisor brings the process back up on the freshly
  built `dist/`.

The job exposes `willRestart`; the UI watches the `restart` step (and the
dropped connection), then waits for a different boot confirming the exact target.

## Run-mode requirement

Self-restart requires an external supervisor. A clean, confirmed `serve`
deployment can build without a supervisor and leave restart to the operator.

| Run mode | `mode` | `canUpdate` | Behaviour |
| --- | --- | --- | --- |
| `pnpm dev` (tsx watch + vite) | `dev` | `false` | Refused. tsx/vite already hot-reload; `git pull` by hand (rebuild `core` if it changed). A `git pull` mid-job would race tsx watch. |
| `node dist/index.js` under systemd | `serve` | `true`, `supervised` | Full self-update incl. auto-restart. |
| Managed launcher under systemd | `serve` | `false`, `supervised` | Use the launcher CLI. UI check returns local information. In-place update and preparation requests receive HTTP 409. Supervised restart stays available. |
| `node dist/index.js` without a supervisor | `serve` | `true`, not `supervised` | Updates + builds, but does **not** auto-restart; restart manually. |

Detection: `serve` when the entrypoint is `…/dist/index.js`, `dev` when it is a
`.ts` file (tsx). `supervised` is `process.env.INVOCATION_ID` (set by systemd).
A dirty working tree blocks the update up front (`git pull --ff-only` would
fail) and is surfaced in the UI.

Version queries use `git --no-optional-locks status --porcelain` to detect changes
without competing with the updater for `index.lock`. Pull and rollback retain Git's
normal locking. Avoid concurrent Git operations in the application checkout during
Update, especially on the first upgrade from a build that still polls with plain
`git status`. A failed pull can be retried after the other operation finishes.

## Install the supervisor

```bash
./scripts/install-service.sh
```

Installs `deploy/arriero.service` as a `systemd --user` unit with resolved
absolute paths and a `PATH` that lets the update job find `node`/`pnpm`/`git`.
The script needs **no sudo** (it refuses to run as root and writes only under
`~/.config/systemd/user/`). The one step that can need privilege is enabling
linger (so the node runs without an active login session) — it writes a
root-owned file, so on a headless host run `sudo loginctl enable-linger $USER`
once; the script skips this when linger is already on and prints that command if
it can't enable it unprivileged.

Two unit settings are load-bearing:

- **`Restart=always`** — the self-`SIGTERM` exits 0; the unit must restart on a
  clean exit, not only on failure.
- **`KillMode=process`** — on restart systemd kills only the main process, so
  the detached managed `llama-server` children survive and are re-adopted by
  `process/reconcile.ts` on the next start (matching the app's default
  survive-restart behaviour). The default `control-group` would kill them.

To undo the installation, `./scripts/uninstall-service.sh` stops and disables
the unit and removes the generated unit file. Linger is left enabled (other
`--user` services may depend on it); pass `--disable-linger` to turn it off
too. Stopping the unit follows the manager's default shutdown behaviour:
detached managed `llama-server` children keep running and are re-adopted the
next time the manager starts.

## API

The per-job routes are node-scoped, so the entry node drives a peer through the
reverse proxy (`/api/nodes/<id>/update`). The `/fleet` aggregation runs on the
entry node only.

- `GET  /api/version` — version + run mode + cached update-availability (cheap, offline-safe).
- `POST /api/update/check` — `git fetch` then report commits behind upstream. **Only the entry node fetches.**
- `GET  /api/update/fleet` — aggregate: cached `upstream` + every node's `/api/version`, with per-node `outdated`/`behindCount` computed on the entry node.
- `POST /api/update` — start an update job (`{ restart }`).
- `POST /api/update/restart` — restart without updating: the same drain +
  self-`SIGTERM` the update job ends with, but with no pipeline in front (env
  changes in `.env` are re-read on boot). Refused with 409 when the process is
  not `supervised` (nothing would bring it back) or while an update job runs
  (that job restarts on its own). Responds `202 { restarting, startedAt }`
  before the drain begins; the logic lives in `update/restart.ts`, deliberately
  outside the byte-identical update kit.
- `GET  /api/update/latest`, `GET /api/update/jobs/:id`, `…/logs`, `POST …/cancel`.

`GET /api/version` also reports `startedAt` — the ISO time this process booted
(stamped at route level by `update/restart.ts:withRuntimeInfo`, so the kit's
`getAppVersion()` stays untouched; peers on older builds default to `null`).
The Nodes page uses it as the restart confirmation signal: after
`POST …/restart` it polls the node's `/api/version` until `startedAt` changes.

## Manual pull/build skew detection (build stamp)

An operator can change the checkout or run `pnpm build` while production still
serves an earlier release. Version reports distinguish checkout HEAD, compiled
files and the boot that confirmed the active state. An unconfirmed source
blocks further in-place updates.

The API build runs
`scripts/write-build-info.mjs`, which records the built commit into
`apps/api/dist/build-info.json`. `update/build-info.ts` (repo-specific, not
part of the shared kit) reads the stamp twice — once at process start (the
commit the running code was built from) and again on each version read (the
commit currently on disk) — and `withRuntimeInfo` derives two `AppVersion`
flags:

- `buildPending` — checkout HEAD differs from the stamped dist commit. Inspect the
  checkout and rebuild and restart manually before the next update.
- `restartPending` — stamped dist commit ≠ the commit loaded at process start:
  a newer build sits on disk; plain **Restart** applies it.

Both flags (and `builtCommit`/`runningCommit`) are `null` — unknown, never a
fake `false` — when no stamp exists: dev mode, tests, or a dist built before
stamping. The Nodes page shows `build pending` / `restart pending` badges and
suppresses the teal "up to date" marker. A fresh check surfaces `updateAdvice`
on the checking node when the selected route needs manual intervention.

## Fleet view

The fleet update surface lives on the **Nodes** page (`#/nodes`, a **Network
page** — ignores the node switcher; `#/update` is a legacy alias), merged with
the peer registry: one card per node — self plus every registered peer — carries
both registry controls (edit/remove, reachability from the same
`/api/update/fleet` fan-out) and update state, with the latest remote commit at
the top.

- The remote state is fetched **once, on the entry node** (`/api/update/check`,
  run automatically when the page opens and the cached check is older than
  15 minutes, then on demand). Peers fetch when planning or starting an update. Their
  `/api/version` just reports their own HEAD, and the entry node compares each
  HEAD to the cached upstream to derive `outdated`/`behindCount`.
- A card shows its commit + date only when the node is **behind**; an up-to-date
  node shows just a marker. Per-card **Update** is enabled only when the node is
  `outdated && canUpdate && !dirty` with protocol support. Legacy peers need manual adoption.
- Per-card **Restart** (supervised, reachable nodes only) hits
  `POST /api/update/restart` and shows "restarting…" until the node's
  `/api/version` comes back with a new `startedAt` (2-minute confirmation
  timeout). It exists for changes an update cannot deliver — edited `.env`,
  a wedged manager — and drains the proxy exactly like the update restart.
- **Update all** updates every eligible node **peers first, entry node last**
  (restarting the entry node severs the UI and the reverse proxy to peers); the
  fleet view then polls until each node returns on the new commit. Dev / dirty /
  unreachable nodes are shown as such and skipped.

This rides on the F0 reverse-proxy transport; deeper remote control (logs,
lifecycle parity) is the F1 federation layer.

## Browser-cache freshness after an update

Three layers keep the managing browser off a stale bundle after a restart:

- **Static cache headers** (`http.ts`): a wrapper middleware around the
  `web/dist` static mount stamps `Cache-Control` on every static response —
  `no-cache` for `index.html` (direct hits and the SPA deep-link fallback), so
  the browser revalidates the entry document on every navigation, and
  `public, max-age=31536000, immutable` for `/assets/*`, which are content-
  hashed by Vite and safe to cache forever. API namespaces (`/api/`, `/v1`,
  `/proxy/`) are never stamped.
- **Auto hard-reload of the updating tab** (`NodesView`): when the self node's
  update job applies (fleet reports the new commit after restart), the tab
  re-fetches its own document with `cache: "reload"` (bypasses and refreshes
  the HTTP cache — `location.reload(true)` is deprecated) and then reloads
  (`ui/utils/reload.ts:forceReloadUi`).
- **Version-mismatch watchdog** (`ui/use-ui-version-guard.tsx`): the build
  embeds the git commit into the bundle (`__ARRIERO_UI_COMMIT__`, Vite
  `define`); a long-lived tab compares it against `/api/version` — preferring
  `builtCommit` over checkout HEAD, so a pull without a build never prompts a
  reload into an unchanged bundle — on window
  focus and every 10 minutes (throttled to one check per minute) and shows a
  one-shot reload notification on mismatch. Disabled in dev (Vite serves live
  sources; the config-load-time commit would go stale mid-session). The prompt
  is remembered per `(ui commit, server commit)` pair in `sessionStorage`, so
  an unsupervised `serve` node whose dist was rebuilt but whose process was not
  restarted (persistent mismatch) prompts once, not on every focus.

## Shared kit contract

The shared `update/input.ts` and the host's `update/input-policy.ts` run both at startup and inside the standalone adoption helper. Keep them self-contained with erasable TypeScript, type-only imports and Node built-ins. The helper loads these sources directly from the reviewed commit. Each host supplies a historical fixture via `test/update-input.ts` for the shared startup and offline tests.

All three applications share the managed launcher engine (`scripts/release-launcher.mjs`), preparation script, `update/prepare.ts`, `update/managed.ts` and contract tests for preparation and activation. Each application supplies a small launcher entry, `update/release-host.ts`, its own maintenance entry and service integration. The installer copies the entry, engine and `update-space.mjs` into the same private control directory. Keep all three files together. Installing a different supervisor requires a separate compatible upgrade.

The update domain doubles as a **copyable kit** shared with the sibling repos
(`llm-arena`, `rag-manager`; the canonical contract text lives in
`llm-arena/docs/self-update.md`). The seam is `apps/api/src/update/adapter.ts`
— the only repo-specific file among the core modules: it re-exports the update
schemas/types from the repo's own `core` package and provides
`updateAdapter = { appName, rootDir, updateSnapshot, logsDir, updateBoot, traceBlockingSection, newJobId(), beforeMerge(), beforeRestart() }`.
The in-place runner waits for `beforeMerge` and rechecks the original branch, commit, clean tree and boot receipt before changing files. A failed hook stops the job before the merge. Arriero and rag-manager return immediately. Arena requires a database backup.
Here `beforeRestart` performs the proxy drain (503 + bounded wait for
non-resumable in-flight requests) before the self-`SIGTERM`.

Shared files include `release.ts`, `startup.ts`, `release.test.ts`, `offline.test.ts`,
`bootstrap-update.mjs`, `offline-update.mjs`, `update-release.mjs`, `version.ts`, `runner.ts`,
`repository.ts`, `logs.ts`, `version.test.ts`, `runner.test.ts`,
`utils/log-tail.ts`, plus the whole `jobs/` background-job kernel
(`docs/BACKGROUND_JOBS.md`) that the update runner is built on — keep them
free of repo-specific imports (only local kit modules, node builtins,
`../jobs/*.js`, and `../utils/log-tail.js`; the `jobs/` files import nothing
repo-specific at all). `scripts/check-update-kit.mjs` verifies byte-identity
against sibling checkouts and silently skips absent ones. Repo-specific here:
`fleet.ts` (multi-node aggregation + the `currentUpstream`/`commitsBehind` git
helpers), the routes, and the fleet UI. The `App*`/`UpdateJob*` Zod schema
block in `packages/core` is part of the contract — keep field names and enum
values identical across repos.
