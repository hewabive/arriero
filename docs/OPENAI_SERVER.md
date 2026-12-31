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
   An explicit proxy target model takes precedence. With neither value set, the proxy passes
   through the request model.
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
The mock profile needs no weights. Check `GET /v1/models` on the local server for its model ID.

The [launcher](https://github.com/simplexai-labs/PolyStrata/blob/f64d85030a9366096f6313e72b9dd3d8bf01fc81/terminal/serve/server_parts/launcher.py)
accepts these flags. The [health handler](https://github.com/simplexai-labs/PolyStrata/blob/f64d85030a9366096f6313e72b9dd3d8bf01fc81/terminal/serve/server_parts/http_handler.py#L1024-L1043)
can return HTTP 200 with `loaded` false. Both profiles require `loaded` true. Keep lazy startup
disabled for this policy. Model residency follows process lifetime. Arriero does not invoke
PolyStrata's native load, unload or slot operations.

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

Input paths are absolute or relative to the working directory. Preflight checks readability.
For roles with an `argument`, the launcher repeats the flag with each absolute path. Other
roles only track dependencies. The Hugging Face delete check uses both original and resolved
paths from the live launch, even after the instance is edited.

Configured servers inherit common system paths, locale, GPU selection, thread settings and
model cache paths. Manager credentials, tokens and proxy variables are excluded by default.
Set any required overrides explicitly in the instance environment. The child runs as the
manager's OS user and can still access that user's files.

A running process keeps the launch-time host, port, served model, probe policy, concurrency
limit and declared memory draws. Changes appear as configuration drift until restart.
File identity uses path, size and modification time.
The config file is opaque. Changes to undeclared weights referenced inside it, or a Python package behind
a module name, can require manually refreshing the measured baseline.
