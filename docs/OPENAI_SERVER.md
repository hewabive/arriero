# Manage an OpenAI-compatible server

Use the `openai-server` kind for an installed foreground server with a loopback HTTP listener,
a GET readiness endpoint and OpenAI chat completions. Arriero owns the process tree and can
start it on demand through a proxy route. The engine and its weights must already be installed
on the serving node. Keep the local HTTP interface accessible without credentials and put public
authentication at the Arriero proxy.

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

## PolyStrata

Copy [polystrata.json](examples/engines/polystrata.json) for a resident engine or
[polystrata-mock.json](examples/engines/polystrata-mock.json) for a scripted smoke test.
Use the PolyStrata Python environment and set the working directory to the checkout's
`terminal` directory. For the resident engine, enter the run JSON produced by PolyStrata
setup in **Configuration file**. This file is separate from the Arriero definition.
In **Model weights**, list the local files or directories the run JSON references, one per line.
This optional list lets Arriero protect those weights from deletion and track their identity.
Use **Native executable** for the actual executable selected by the run JSON and **Tokenizer
files** for its tokenizer assets. These roles have no launch argument. A directory works
for memory assessment. List individual files for live launch drift detection as well.
After replacing either component, reload the server, repeat qualification and capture a
fresh measured memory baseline. The final resident snapshot does not measure peak usage
during a long prefill or parking.
The mock profile needs no weights. Check `GET /v1/models` on the local server for its model ID.

The [launcher](https://github.com/simplexai-labs/PolyStrata/blob/f64d85030a9366096f6313e72b9dd3d8bf01fc81/terminal/serve/server_parts/launcher.py)
accepts these flags. The [health handler](https://github.com/simplexai-labs/PolyStrata/blob/f64d85030a9366096f6313e72b9dd3d8bf01fc81/terminal/serve/server_parts/http_handler.py#L1024-L1043)
can return HTTP 200 with `loaded` false. Both profiles require `loaded` true. Keep lazy startup
disabled for this policy. Model residency follows process lifetime. Arriero does not invoke
PolyStrata's native load, unload or slot operations. The resident example allows 60 seconds
for shutdown, including pending disk writes. Adjust this for the workload and storage.
A clean process exit alone does not verify that every cached history was saved.

## Qualify a server

Run the developer command from the checkout with a trusted local JSON file. The command
starts the executable twice. It uses a temporary Arriero database and config, two loopback
ports and a managed instance with eviction disabled. The engine still has the operator's
normal filesystem and device access.
Stop other GPU workloads first if the model needs the device.

```sh
pnpm --silent --filter @arriero/api engine:qualify "$PWD/qualification.json" > report.json
```

For the scripted PolyStrata check, copy [mock.json](examples/qualification/mock.json) and
[polystrata-scripted.json](examples/qualification/polystrata-scripted.json) next to the
`polystrata/` checkout. Pass the absolute path to the copied `mock.json`. The scripts follow
the probe order, including the cancelled turn and its follow-up. The mock exercises the
upstream HTTP implementation without loading weights.

For inference, copy [polystrata.json](examples/engines/polystrata.json) alongside this example
and substitute your actual checkout, version, run config and weight filenames.

```json
{
  "version": "27396a3a191454fe846e31178908fb5c61aeceeb",
  "nativeVersion": "27396a3a191454fe846e31178908fb5c61aeceeb",
  "definition": "polystrata.json",
  "binary": "polystrata/terminal/.venv/bin/python",
  "cwd": "polystrata/terminal",
  "engineConfig": {
    "servedModelName": "qwen4-35b-a3b-ud-q3_k_xl",
    "model": "strata-qwen4-ud-q3_k_xl.json",
    "assets": {
      "weights": ["/models/part-1.gguf", "/models/part-2.gguf"],
      "native": ["engine-poly/strata-poly"],
      "tokenizer": ["/models/pack/tokenizer"]
    }
  },
  "reasoningEffort": "none"
}
```

Both labels are operator-supplied. Set `version` to the server revision and optional
`nativeVersion` to the actual native build revision or binary checksum. The values can
differ for prebuilt engines. Omit the latter if unknown and the report will show null.

The definition, binary and working directory resolve from the input file. Model and
asset paths resolve from the working directory.
Additional instance `args`, `positionalArgs` and `env` are optional. Arriero supplies the host
and port. Set `engineConfig.servedModelName` if upstream `/v1/models` advertises more than
one model. With an explicit served ID, the runner publishes the alias `qualification`.
Otherwise it uses the single discovered ID as the public name. The runner verifies
readiness, model discovery and config reload, then sends chat requests
through the Arriero proxy. The checks cover a short answer, SSE, two clients requesting distinct
replies under the configured limit, client cancellation followed by another answer, separate
reasoning with a numeric answer and a structured tool call. The reasoning probe requests
`low` regardless of `reasoningEffort`. No tool is executed.

The JSON report includes startup time, per-check outcomes, a resident memory snapshot
from the process tree and the time for a new request to restart the stopped instance and
receive a response. The `stops.beforeRestart` and `stops.afterRestart` records separate
observed PID cleanup from graceful exit and include elapsed milliseconds, exit code,
signal and escalation. The exit code and signal describe the server process. On Linux, killing
a remaining worker also sets `escalated` even if the server exited with code zero.
Surviving processes prevent a restart. The command requires both
cleanups and two zero exits without signals or escalation for `shutdownVerified` and
a successful exit. A fresh completion does not establish cache recovery. Device memory comes
from NVML and is null without a matching observation. These are single-run measurements.
The two-client probe verifies reply routing. A separate integration test holds the
first request, cancels a queued client and counts requests at a scripted upstream.
The live cancellation probe checks client recovery only. Use the engine log to verify upstream cancellation.
The command exits nonzero for any failed check, including unsupported capabilities. Setup,
discovery and lifecycle errors can prevent a complete report. Diagnostics and engine logs
go to stderr and may include private paths or prompts.

See the [PolyStrata qualification run](qualification/polystrata-27396a3a.md) for one
tested configuration, including cancellation and shutdown observations.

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

Without an override Arriero keeps its usual grace periods (10 s for ordinary stops, 5 s
for restart and 2 s for deletion). If `ARRIERO_STOP_MANAGED_ON_EXIT=true`, the definition
overrides the manager's `ARRIERO_SHUTDOWN_TIMEOUT_MS` fallback for this instance. Allow
extra time in any outer service manager for shutdown and cleanup. For example, the
sample systemd unit has a 20 s stop timeout, shorter than the resident example's grace.

On Linux the supervisor records process identities before sending SIGTERM. The same deadline
applies to the server and its workers. The run and its declared assets stay protected while
the supervisor waits for the group to finish, including after the server exits. DELETE returns
409 if cleanup cannot be confirmed. Retry after checking the outstanding processes.
Keep workers in the detached process group so the supervisor can identify them even if
their parent exits unexpectedly.

Input paths are absolute or relative to the working directory. Preflight checks readability.
For roles with an `argument`, the launcher repeats the flag with each absolute path. Other
roles only track dependencies. The Hugging Face delete check uses both original and resolved
paths from the live launch, even after the instance is edited.

Configured servers inherit common system paths, locale, GPU selection, thread settings and
model cache paths. Manager credentials, tokens and proxy variables are excluded by default.
Set any required overrides explicitly in the instance environment. The child runs as the
manager's OS user and can still access that user's files.

A running process keeps the launch-time host, port, served model, probe policy, concurrency
limit, shutdown grace period and declared memory draws. Changes appear as configuration drift until restart.
File identity uses path, size and modification time.
The config file is opaque. Changes to undeclared weights referenced inside it, or a Python package behind
a module name, can require manually refreshing the measured baseline.
