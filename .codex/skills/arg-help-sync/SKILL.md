---
name: arg-help-sync
description: Inspect llama.cpp argument snapshot drift or route llama.cpp, vLLM and SGLang article updates to the selected versioned help publisher.
metadata:
  short-description: Route versioned engine help work
---

# Argument help in Arriero

Read the [workflow](../../../docs/ARGUMENT_HELP_WORKFLOW.md) to distinguish checkout drift,
installed help and publisher revisions. Keep bundled snapshots and legacy headers intact.

For a development refresh use the [batch API](../../../docs/SOURCE_REPOSITORIES.md#batch-api)
on the selected node. Check each result and read publisher coverage after completion.
Scope requests to one repository unless the user wants a wider refresh. Never register an
unreviewed origin. A matching generated table does not prove CLI compatibility.

For authoring, use [developer setup](../../../docs/ARGUMENT_HELP_WORKFLOW.md#developer-setup)
to locate or clone the chosen publisher under `runtime/help-publishers/`. Refresh the engine
through [Arriero Sources](../../../docs/SOURCE_REPOSITORIES.md#refresh-an-engine-checkout)
when needed. Pass its actual `repoPath` to the publisher. Read the nested repository's
instructions and skill on main before editing. For the Russian publishers, run the
[tools from main](../../../docs/ARGUMENT_HELP_WORKFLOW.md#maintaining-an-edition)
and pass the selected worktree's `content/` with `--content-dir`. Use the latest editorial
tag of the requested version for historical corrections. Keep runtime registry changes separate.
For installation or rollback, follow the [operator guide](../../../docs/ENGINE_HELP_EDITIONS.md).

For vLLM and SGLang, **Check releases** reads the stable tags on the configured origin.
After a source refresh, run the publisher's `inventory` over the maintained interval and
preview `prepare` against a verified base. Compare the two upstream commits with Git.
Trace changed behavior, defaults and related examples even when declarations match.
Keep versioned extractors and editorial review in the publisher.
