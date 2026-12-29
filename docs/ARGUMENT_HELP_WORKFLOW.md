# Argument help workflow

Choose the operation before changing files. Arriero can compare its frozen llama.cpp reference with a
source checkout, run a different engine build and display a third edition for standalone reading.
These versions can legitimately differ.

| Goal | Where to work |
| --- | --- |
| Read, install, pin or roll back published help | [Engines → Components](ENGINE_HELP_EDITIONS.md#operator-workflow) on the owning node |
| Correct an article or prepare help for another engine release | [Set up the publisher](#developer-setup) and [select a target](#maintaining-an-edition) |
| Inspect differences between the bundled llama.cpp snapshot and a local checkout | The read-only commands below |
| Compare one llama.cpp edition with a selected build | [Components → Compare local help](ENGINE_HELP_EDITIONS.md#compare-local-help) |
| Check the latest vLLM or SGLang source release | [Sources → Check releases](SOURCE_REPOSITORIES.md#check-stable-releases) |
| Change runtime controls or estimation | The Arriero registry, adapters and tests |

## Developer setup

Start on the development node with the Arriero checkout. Use the running node's actual
[runtime root](RUNTIME_LAYOUT.md#runtime--processes-models-sources-builds). By default it
is `runtime/` under Arriero's home. Check `ARRIERO_HOME` and `ARRIERO_RUNTIME_DIR` if customized.
Paths reported by a remote node belong to that machine.

| Engine | Arriero source ID | Default source under runtime | Russian publisher under runtime | Example target → upstream tag |
| --- | --- | --- | --- | --- |
| llama.cpp | `llama-cpp` | `sources/llama.cpp` | [`help-publishers/llama-cpp-help-ru`](https://github.com/hewabive/llama-cpp-help-ru) | `b11539` → `b11539` |
| vLLM | `vllm` | `sources/vllm` | [`help-publishers/vllm-help-ru`](https://github.com/hewabive/vllm-help-ru) | `0.31.0` → `v0.31.0` |
| SGLang | `sglang` | `sources/sglang` | [`help-publishers/sglang-help-ru`](https://github.com/hewabive/sglang-help-ru) | `0.5.21` → `v0.5.21` |

Use [Sources](SOURCE_REPOSITORIES.md#sync-a-development-node) for both engine sources
and registered publisher clones. Sync all refreshes existing checkouts in one operation.
Installing a release in Components creates validated files under `engine-help/`. Neither those
files nor a data-only offline bundle contain a publisher working tree. An alternate collection
or translation has its own origin, language, revision history and instructions.

### Check out the publisher

On a new machine select **Add publisher → Clone for development**. For an existing
clone review its origin and use **Register**. To clone manually, choose the repository name from the table. Run this example once
from the Arriero root for a missing destination. Set `RUNTIME` to the actual absolute runtime
directory if the default differs. Use the HTTPS clone URL from the table with a `.git` suffix
on a machine without GitHub SSH access.

```sh
RUNTIME="$PWD/runtime"
PUBLISHER=llama-cpp-help-ru
DEST="$RUNTIME/help-publishers/$PUBLISHER"
mkdir -p "$RUNTIME/help-publishers"
git clone --branch main --tags -- "git@github.com:hewabive/$PUBLISHER.git" "$DEST"
```

For an existing destination, confirm that `git -C "$DEST" rev-parse --show-toplevel` resolves
to that directory itself. An empty directory can lead Git up to Arriero. Inspect the publisher's
`origin`, branch, local commits and working tree. Preserve local work. To refresh a clean
`main` from a trusted origin, fetch all release tags with `git -C "$DEST" fetch --tags origin`
and fast-forward with `git -C "$DEST" merge --ff-only origin/main`. Stop on divergent history
or a moved tag. Never force a tag update or reset a developer checkout.

Check `series.json` against the expected collection ID (`hewabive/$PUBLISHER`), component,
language and protocol. In the publisher root read its `AGENTS.md`, `CLAUDE.md`, `README.md`,
`AUTHORING.md` and its own `arg-help-sync` skill. These files belong to an independent repository.
Use Python 3.12, Git and Node.js 24. Run `python3 -B publisher.py verify` from its `main`
checkout to check the release index, package tags and matching editorial trees. An engine-only
pull leaves publisher clones unchanged. A data-only bundle cannot supply editorial history.
Independent collections may use their own authoring layout.

### Share the engine checkout

1. Select the development node and [refresh the source through Arriero](SOURCE_REPOSITORIES.md#refresh-an-engine-checkout)
   when preparing current releases. Use the **source ID** from the table. A previously verified
   local tag is sufficient for reproducing an old edition offline.
2. Pass the resulting absolute `repoPath` as `UPSTREAM` to the publisher agent. On the default
   layout it can resolve `../../sources/<engine-directory>` from its own root. Prefer the actual
   path for external checkouts and `ARRIERO_SOURCES_DIR` overrides. An explicit `--repo` selects
   a different trusted local checkout or bare mirror. Do not create another engine clone per publisher.
3. Verify that the engine's `origin` matches the publisher's `engine.json` exactly. A source
   configured for a fork or mirror can be valid for Arriero but unsuitable for the publisher.
   Do not rewrite its origin. Use a verified copy with the expected origin or report the mismatch.
4. Verify the requested tag and its full commit. Compare with `content/target.json` in the
   [selected worktree](#maintaining-an-edition). Run this example inside `llama-cpp-help-ru`
   on `main` with the source path from step 2. For Python engines include the leading `v`
   only in the upstream Git tag.

```sh
CONTENT="$PWD/content"
VERSION=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$CONTENT/target.json")
TAG="$VERSION"
git -C "$UPSTREAM" rev-parse --verify "refs/tags/$TAG^{commit}"
python3 -B publisher.py check "$VERSION" --repo "$UPSTREAM" --content-dir "$CONTENT"
```

If the tag is missing after a successful refresh, report the missing ref. Do not switch the
operator's checkout, substitute HEAD or infer coverage from an adjacent tag. The publisher
reads Git objects directly. A checkout can serve several releases without changing the installed
engine. No engine build, service restart or help activation is needed.

## Maintaining an edition

Work from the selected publisher's **main checkout** after [developer setup](#developer-setup).
Use the current instructions, skill, templates, publisher and extractor archive there for
every edition. The selected content pins the specific extractor revision. The editorial
history is independent of the [reader protocol](ENGINE_HELP_EDITIONS.md#repository-protocol).

| Task in the Russian publishers | Working tree for `content/` |
| --- | --- |
| Correct the current edition | `main` |
| Advance to the next engine release | `main` from the latest published base |
| Correct an earlier release | Linked maintenance worktree from its latest `edition/<version>/r<N>` tag |
| Fill a gap before the current version | Linked worktree starting at the preceding published edition |

Use the publisher README's **Selecting a worktree** procedure. Place temporary worktrees
beside the publishers under `runtime/help-publishers/worktrees/`. Pass `--content-dir "$CONTENT"`
to the tools on `main`, with `CONTENT` set to the selected worktree's absolute `content/`
directory. Check the actual version in its metadata. Commit article edits in that worktree.
For an older correction, the release advances only `index.json` on `main`. Apply any relevant
fixes to later editions separately. Preserve both tag families when distributing a developer clone.

1. Select an explicit engine release. Verify the full upstream commit and extractor. Use committed
   objects from a trusted local source repository or mirror. Leave the operator's checkout in place.
2. Inventory release tags with the publisher's `inventory` command. For a correction,
   reproduce the selected snapshot with `sync --diff` and edit
   only that version. For a new target, preview `prepare` against an explicit published base, then
   replace the clean base content with a draft using `--write`. Check older publisher clones for command
   availability. A missing tool is a reason to inspect the clone's revision.
3. For vLLM and SGLang, compare the maintained range of stable tags against the edition
   index with `inventory`. This also catches new patches on older release lines. Verify the
   base and target commits, then inspect `git -C "$UPSTREAM" diff "$BASE_SHA" "$TARGET_SHA"`
   alongside the `prepare` preview. Trace default resolution, feature gates, scheduler behavior
   and related examples even for unchanged declarations. Record findings in the publisher.
4. Review changed declarations against the pinned implementation, including aliases, deprecations,
   defaults, references from neighbouring articles and [phantom rows](CASE_PHANTOM_HELP_ARGS.md).
   Check moved declarations against their new source paths. Reused text still needs review.
5. Validate the target against the source and run the publisher checks. Review the proposed
   package before an authorized release. Keep earlier tags and editions available. Publication
   and activation on an installation are independent operations.

## Read-only diagnostics in Arriero

The [Sources page](SOURCE_REPOSITORIES.md#interpret-coverage) compares each registered
publisher with local engine sources. Use Components to find editions for installed engines.
The following legacy commands inspect the frozen compatibility baseline only.

```sh
pnpm --filter @arriero/api args:docs:source-sync
pnpm --filter @arriero/api args:docs:source-sync -- --diff
pnpm --filter @arriero/api args:docs:quality
```

Omit `--diff` for the status report. A null `inSync` means the comparison is unavailable.
The llama.cpp reader compares the generated block in `tools/server/README.md` with the snapshot and reports
names missing from `common/arg.cpp`. A literal match alone cannot prove a flag is enabled in a build.

## Transition from article-backed controls

Preserve the [first application upgrade](SELF_UPDATE.md#first-upgrade-to-versioned-engineering-help).
Older processes can reread files while Git updates the working tree. Keep the original llama.cpp
article filenames and runtime headers from `e48a0b57`, both Python extracts and all three bundled
snapshots intact. The Arriero CLI rejects `--write`. The quality gate checks the legacy baseline.

New readers strip the historical controls in memory. The API validates
`apps/api/src/arguments/llama-registry.json` independently of the articles. Review new aliases,
environment bindings, controls, preset rules and estimation classes there. Preserve spellings used
by older installations. The selected binary supplies accepted flags, defaults and choices. An
uncertain set of choices stays open for input. For KTransformers require explicit distribution
and kernel coverage as described in [edition matching](ENGINE_HELP_EDITIONS.md#matching).
