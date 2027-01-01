# Connect and maintain an external inference engine

Keep installation of new engines outside Arriero. Operators and agents follow upstream
instructions on the serving node. This avoids maintaining an installer API and UI for
each release process. Existing built-in installers remain available on hosts without agents.

Arriero manages the foreground process, routing and resources through the
[OpenAI server adapter](OPENAI_SERVER.md).
Use [external providers](EXTERNAL_PROVIDERS.md) when another service owns the process.
Consider a [dedicated adapter](ENGINE_ADAPTERS.md) only when the generic contract cannot
express a required launch, lifecycle or resource policy.

## What belongs in the repository

Document a finding here when it affects Arriero integration, is hard to discover from
upstream instructions and is likely to survive a version change. Put shared behavior in
the [adapter contract](OPENAI_SERVER.md#definition-contract). Add a small, portable
[profile pair](OPENAI_SERVER.md#example-profiles) only for a distinct integration pattern.
An example carries no release or hardware support guarantee.

Keep build recipes, local patches, hardware workarounds, timings and trial results in the
private installation record. Turn a reproducible Arriero defect into a focused regression
test. Reserve published qualification records for maintained support commitments.

## Installation record

**Before changing the node**, create or append to
`<data-dir>/engine-installations/<id>/INSTALL.md` in the effective [data directory](RUNTIME_LAYOUT.md).
Use a stable installation ID across upgrades. For an isolated trial use
`<lab>/engine-installations/<id>/INSTALL.md` outside disposable node homes and engine directories.
The agent or operator maintains this record. Use private permissions such as `umask 077`.

Keep the current state and restart instructions at the top. Append a dated entry per change,
including failures. Link retained scripts and manifests where they capture the details.

| Record | What another operator needs |
| --- | --- |
| Restart | Current revision, working directory, exact command for a stopped node, route, checks and log locations |
| Changes | Operator, previous state, upstream revision, artifact hashes, commands, dependencies, patches and system changes |
| Ownership | Engine and model paths, shared files, symlinks, caches, configuration and backups |
| Arriero | Node, definition, qualification input, catalog ID, instance name, ports, target and model record IDs, public and upstream names |
| Outcome | Real or simulated inference, failed checks, both stops, known limits and outstanding work |
| Recovery | Exact rollback and removal steps, files to keep and checks for surviving workers |

Keep secrets, signed URLs, real user prompts and environment dumps out of the record.
Return its path and unresolved risks to the operator even on failure.

## Prepare a profile

1. Check the engine's foreground command, loopback binding, model ID, readiness signal and
   worker behavior. Pin the build and verify available checksums. Identify shared assets.
2. Adapt a [profile](OPENAI_SERVER.md#example-profiles) or write a definition. Declare local
   dependencies even when a native configuration file already names them.
3. [Qualify the server](OPENAI_SERVER.md#qualify-a-server) on an isolated node before publishing
   a live route. Retain the command status, report and diagnostics privately. Record any
   unsupported probes. Use the [UI](OPENAI_SERVER.md#add-a-server) or the HTTP steps below.

For a disposable Linux node, choose unused ports and start the built manager from the
repository root. Save the printed home for restart. This isolates configuration and state.
The child still has the operating system user's file and device access.

```sh
umask 077
node_home=$(mktemp -d) || exit 1
printf '%s\n' "$node_home"
env -i PATH="$PATH" HOME="$node_home" LANG=C.UTF-8 \
  ARRIERO_INSTALLATION_DIR="$node_home" ARRIERO_HOME="$node_home" \
  ARRIERO_HOST=127.0.0.1 ARRIERO_PORT=18087 ARRIERO_STOP_MANAGED_ON_EXIT=true \
  node apps/api/dist/index.js
```

## Register through HTTP

Use the serving node's authentication. Before creating or retrying, inspect `GET /api/path-catalog`,
`GET /api/instances` and `GET /api/proxy/config` (including `data.targets` and `data.models`).
Match by identity and save returned IDs. On a new node resolve paths, ports and IDs again.

1. Copy only the definition to `<config-dir>/engines/<id>.json`. Check `GET /api/config/state`
   for unrelated pending edits before `POST /api/config/reload` with `{}`. Require `data.applied` and
   confirm the ID in `GET /api/engine-definitions`.
2. Register the absolute executable path with `POST /api/path-catalog` using
   `{"name":"lab-binary","kind":"binary","engineKind":"openai-server","path":"/opt/engine/bin/server"}`.
3. Build the instance body from the tested qualification input using the mapping below.
   Send it to `POST /api/instances/preflight`. Require `data.ok` and review `data.issues` even on HTTP 200.
   Test missing assets with a nonexistent path in an unsaved copy. Create the instance with
   the valid body via `POST /api/instances` and check `GET /api/instances/<name>/preflight`.

| Instance field | Value |
| --- | --- |
| `name`, `kind`, `binaryPathRefId` | Unique name, `openai-server`, catalog response `data.id` |
| `cwd`, `env`, `positionalArgs` | Absolute working directory and any tested overrides |
| `engineConfig` | Copy the input's object, add `type: "openai-server"` and `definitionId` from the definition's `id` |
| `engineConfig.servedModelName` | Upstream model ID, especially when the public alias differs |
| `args` | Copy the tested flags and add `"--host": "127.0.0.1"` and `"--port"` with a free engine port |
| `scheduling.evictionPolicy` | The qualification runner uses `never`. Choose deliberately for the serving node |

4. For instance `lab-engine`, create a target with `POST /api/proxy/targets` and
   `{"name":"lab-target","endpointId":"instance:lab-engine","model":null}`.
   The instance supplies the upstream ID.
5. Publish with `POST /api/proxy/models` and
   `{"modelId":"lab-public","visible":true,"routeTo":{"type":"target","id":"<target data.id>"}}`.
   Save the returned model record's `data.id` separately from the public `modelId`.

## Verify the saved route

- Confirm the alias in `GET /v1/models`. Send fresh chat and streaming requests through
  `POST /v1/chat/completions`. Check the answer, the response model name and the engine PID.
  Match the target and exclude a proxy cache hit in
  [request traces](API_PROXY_FOUNDATION.md#admin-diagnostics) via `GET /api/proxy/traces?modelId=lab-public&limit=2`.
- Record the server and worker PIDs while running. Drain requests and call
  `POST /api/instances/<name>/stop` with `{}`. Poll `GET /api/instances/<name>` through the
  configured grace and cleanup window. Require a null PID and `exited` or `stopped`.
  Verify worker exit separately, including workers in other process groups.
- In the lab, follow the saved restart instructions from a fresh shell with the same node
  home. A different prompt should reach the same target with a new engine PID. Stop and
  check cleanup again. Respect the operator's restart window on a live node.

## Upgrade, roll back or remove

Keep the previous binary, definition and instance settings. Qualify the replacement
separately. Drain traffic through every route to the instance and confirm exit before
switching. Recheck the saved route and [memory assessment](MEMORY_ESTIMATION.md#instance-assessment-and-drift-detection).
On failure restore the previous settings and binary, reload and repeat the checks.

For selective removal, save the configuration and any needed logs **before** deleting
the instance. Deletion clears its run history, logs and memory assessment. Check other
routes, pipelines and instances for shared references. After draining and stopping, remove
only records owned by this installation in dependency order.

| Operation | Key |
| --- | --- |
| `DELETE /api/proxy/models/<id>` | Internal model record ID. The public alias is a different field |
| `DELETE /api/proxy/targets/<id>` | Target ID, once no routes or pipelines use it |
| `DELETE /api/instances/<name>` | Instance name. On 409 retain files and recheck lifecycle and configuration before retrying |
| `DELETE /api/path-catalog/<id>` | Catalog ID, only if unused |
| Remove the unused definition and `POST /api/config/reload` | Filename stem matching the definition ID |

Verify the alias is gone and neighboring routes still answer. Recreating records issues
new IDs. Preserve shared weights, the private record and recovery files. Arriero's live
file protection covers runs on this node only. Check other users of [shared storage](SHARED_MODELS_DIR.md)
before removing any files.
