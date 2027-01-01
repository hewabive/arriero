# Manage an OpenAI-compatible server

Use the `openai-server` kind for an installed foreground server with a loopback HTTP listener,
a GET readiness endpoint and OpenAI chat completions. Arriero owns the process tree and can
start it on demand through a proxy route. The engine and its weights must already be installed
on the serving node. Keep the local HTTP interface accessible without credentials and put public
authentication at the Arriero proxy.

See the [operator guide](ENGINE_INSTALLATION.md) for installation, HTTP registration and
maintenance. To adapt an installed server, choose an [example](#example-profiles)
or use the [definition contract](#definition-contract).

## Add a server

1. Register the executable in **Path catalog** as a binary tagged `openai-server`. For a Python
   module, register the interpreter inside its environment.
2. Use the built-in **Generic OpenAI server** if the program accepts `--host` and `--port`
   and a GET to `/health` returns a successful status once ready. Otherwise copy a definition
   to `$ARRIERO_CONFIG_DIR/engines/<id>.json` (normally `data/config/engines/`).
   Reload configuration on that node using the UI or `POST /api/config/reload`. Check
   `GET /api/engine-definitions` to see the applied definitions. Invalid files or references
   block reload and leave the applied values intact.
3. Open **Instances → New instance → Engine → OpenAI-compatible server**. Select the binary,
   definition, working directory and model input. The working directory defaults to the
   executable's directory. Set **Served model ID** to the exact ID used by the server.
   Leave the managed proxy target's model empty. When the instance has no served ID,
   the proxy passes through the request model.
4. Check the preflight preview. Create the instance and a proxy route to its generated
   `instance:<name>` endpoint. The first request starts the server and waits for readiness.
   Check **Instances** for logs and health. Use declared memory draws or capture and apply a
   measured baseline once the model is resident. There is no analytical VRAM estimate.

## Example profiles

Choose by launch contract. The **definition** describes how Arriero launches and probes a
server. The **qualification input** supplies one installation's executable, settings and
assets. Only the definition belongs in the node's `engines/` directory.

| Launch pattern | Definition | Qualification input |
| --- | --- | --- |
| Python module reading a native run file | [PolyStrata](examples/engines/polystrata.json) | [Config file and tracked dependencies](examples/qualification/qualify-polystrata.json) |
| Positional model plus a separate input flag | [NInfer-all](examples/engines/ninfer.json) | [Weights and n-gram table](examples/qualification/qualify-ninfer.json) |
| Local Hugging Face directory with a relative model ID | [Transformers Serve](examples/engines/transformers-serve.json) | [Shards, config and tokenizer](examples/qualification/qualify-transformers-serve.json) |

- **Opaque run files.** PolyStrata runs from `terminal/` with its own run JSON. Declare the
  selected native executable, weights and tokenizer under `engineConfig.assets`. Its
  [health endpoint](https://github.com/simplexai-labs/PolyStrata/blob/f64d85030a9366096f6313e72b9dd3d8bf01fc81/terminal/serve/server_parts/http_handler.py#L1024-L1043)
  can return HTTP 200 before `loaded` is true. The example waits for that field, so disable
  lazy loading. Arriero controls residency by starting and stopping the process.
- **Flag ownership.** NInfer receives the base file once as a positional argument. The
  `weights` role checks the same path. The `ngram` role emits `--ngram-table`. Supplying that
  flag again in `args` conflicts with the definition.
- **Public responses.** Some servers echo the native model ID in chat responses and SSE
  chunks, even behind an alias. Check both for absolute paths. Where supported, point
  `cwd` at the models directory and use a relative ID such as `Qwen/Qwen3-1.7B` for both
  `model` and `servedModelName`. Keep the local assets declared.

## Qualify a server

Copy `docs/examples/` to a private workspace, preserving the sibling `engines/` and
`qualification/` directories. Adapt the input to the installed build, files, hardware
and model. The runner resolves `definition`, `binary` and `cwd` from the input file.
Local model and asset paths resolve from `cwd`. Set `version` to the actual server
revision. Set optional `nativeVersion` to the loaded backend revision or checksum,
which may differ from the server. Both labels come from the operator.

From the checkout, run the command below with an absolute path to your edited input.
It uses a temporary database and config, two loopback ports and a managed instance
with eviction disabled. It starts the engine twice. Reserve the required devices first.

```sh
umask 077
profile=/absolute/path/to/examples/qualification/qualify-ninfer.json
out=$(mktemp -d "$(dirname "$profile")/qualification.XXXXXXXX") || exit 1
printf '%s\n' "$out"
pnpm --silent --filter @arriero/api engine:qualify "$profile" > "$out/report.json" 2> "$out/diagnostics.log"
```

The runner supplies host and port. Optional `args`, `positionalArgs` and `env` apply to
the instance. Set `engineConfig.servedModelName` to an ID in the native `/v1/models`
response when it lists multiple models. With an explicit ID the runner publishes
`qualification`. Otherwise it uses the single discovered ID as the public name.

For an HTTP smoke test without weights, place [mock.json](examples/qualification/mock.json)
and [polystrata-scripted.json](examples/qualification/polystrata-scripted.json) beside the
`polystrata/` checkout and pass the absolute path to `mock.json`. The separate
[UI mock](examples/engines/polystrata-mock.json) supplies one fixed reply.
Only a real model run can establish inference.

### Interpret the report

The runner verifies readiness, model discovery and config reload, then exercises the proxy.
`passed` requires every check and `shutdownVerified`. An unsupported capability also fails
the command. For example, the Transformers input disables reasoning, so chat can work
while the separate reasoning check fails. Record individual outcomes alongside the verdict.
Setup or lifecycle errors can leave an empty report. Keep stderr private because it can
contain prompts or paths.

| Observation | Interpretation |
| --- | --- |
| Chat, SSE and two distinct replies | Verifies response routing. A single slot may serialize the clients. |
| Cancellation and recovery | A later request succeeded. Check native logs for cancellation of the original generation. |
| Reasoning and tools | The reasoning probe always requests `low` and requires separate reasoning and a correct final answer. The tool probe checks a structured call without executing it. |
| Resident memory | A process-tree snapshot. Device memory is null without a matching NVML observation. Measure peaks separately under the intended workload. |
| Cold restart | A new process answered. Verify disk cache persistence separately by replaying the same histories and checking cached token counts. |

Inspect `stops.beforeRestart` and `stops.afterRestart`. The runner skips restart if observed
processes survive. Both stops must show cleanup and exit code zero without signal or
escalation for `shutdownVerified`. Exit code and signal describe the root process. On Linux
a forced worker kill also sets `escalated`. Some Uvicorn versions re-raise SIGTERM after
HTTP shutdown. This can yield `cleanedUp: true` and `graceful: false` without escalation.

If immediate restart fails, check the preflight error and listening sockets. Even after
all workers exit, sockets in `TIME_WAIT` can prevent Arriero's port check from binding.
Check the server's address reuse policy and retry preflight once the port clears.

## Definition contract

The minimum file for a new id is `{"schemaVersion":1,"id":"sample","name":"Sample"}`.
The id starts with a lowercase ASCII letter and uses up to 64 lowercase letters, digits,
underscores or hyphens. The id `generic` belongs to the built-in definition.

| Field | Meaning |
| --- | --- |
| `adapter` | Defaults to `openai-server`, the only supported value |
| `launch.prefix` | Array of literal argv tokens such as `["serve"]` or `["-m","my_server"]` |
| `launch.arguments` | `argparse-flags` emits a list as separate tokens after one flag. `flag-map` joins a list with commas |
| `http` | `hostFlag`, `portFlag` and `defaultPort` default to `--host`, `--port` and 8000. Managed hosts use `127.0.0.1` |
| `model` | `source` accepts `none` (default), `positional`, `argument` or `config-file`. The latter two require `argument`, e.g. `"--model"`. A config file must be readable relative to the working directory or by absolute path |
| `health` | GET `path` defaults to `/health`. Optional dotted `readyField` must equal `readyValue` (default `true`) in a successful JSON response. `timeoutMs` defaults to 3000 per probe and `startupTimeoutSeconds` to 300 for proxy startup |
| `shutdown` | Optional `gracePeriodSeconds` (integer 1–300) from SIGTERM to forced termination. Applies to stop, restart, deletion, idle and eviction stops and managed shutdown on manager exit. |
| `concurrencyLimit` | Optional positive integer. The proxy queues excess requests across routes and Fusion branches on one instance, even without memory draws. This does not set a server CLI flag or limit direct clients. |
| `inputs` | Optional array of distinct `role` names with a `label`, `required` (defaults to true) and optional `argument`. Each role maps to a list of local paths under `engineConfig.assets`. |
| `options` | Each entry has a flag `key`, `label`, `type` and optional `default`. Types are `text`, `flag`, `integer` with optional `min` and `max`, or `select` with `values` |

The executable receives the prefix, the instance's **Extra arguments** (`positionalArgs`,
a JSON array of strings), any positional model, input flags, sorted flags and the network flags, in that
order. The instance `args` object can supply additional flags. Use canonical `--host` and
`--port` in this object even when the definition maps them to other spellings. A true flag
is emitted once. False and null suppress an option. Reset an override to inherit the profile
default. Arriero passes the tokens directly without shell expansion.

Treat configuration and executables as trusted operator input. Avoid secrets in argv, logs and
versioned files. A definition can change what an interpreter runs. Arriero validates declared
flags but cannot infer aliases or settings inside an engine-specific config file.

Without an override Arriero keeps its [usual grace periods](STATUS_LAYERS.md#l1--process-lifecycle).
If `ARRIERO_STOP_MANAGED_ON_EXIT=true`, the definition overrides the manager's
`ARRIERO_SHUTDOWN_TIMEOUT_MS` fallback for this instance. Allow extra time in any outer
service manager for shutdown and cleanup. For example, the sample systemd unit has a 20 s
stop timeout, shorter than the PolyStrata example's 60 s grace. Allow time for pending disk writes.

On Linux the same deadline covers the server and its workers. Keep workers in the detached
process group so the supervisor can identify them even if their parent exits unexpectedly.

Preflight checks readability of configuration files and declared assets. Positional and
argument models can be opaque IDs. To require a local file, also list it under a required
input role without an `argument`. Keep the two paths identical. Arriero tracks such roles
without adding tokens to the command. For roles with an `argument`, the launcher repeats
the flag with each absolute path. The Hugging Face delete check uses both original and
resolved paths from the live launch, even after the instance is edited.

Configured servers inherit common system paths, locale, GPU selection, thread settings and
model cache paths. Manager credentials, tokens and proxy variables are excluded by default.
Set any required overrides explicitly in the instance environment. The child runs as the
manager's OS user and can still access that user's files.

A running process keeps the launch-time host, port, served model, probe policy, concurrency
limit, shutdown grace period and declared memory draws. Changes appear as configuration drift until restart.
File identity uses path, size and modification time.
List individual files for live drift detection, since overwriting a file may leave its
directory's identity unchanged. After changing the native engine, packages, assets or
launch settings, restart, repeat qualification and refresh the measured memory baseline.
