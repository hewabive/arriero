# API Proxy Foundation

This document is the map of the `arriero` API proxy: the shared contracts, the pure planning layer, the protocol-adapter boundary in front of the OpenAI-compatible and Anthropic-compatible public facades, and the durable configuration behind them. Proxy targets point at entries in a shared API endpoint catalog — managed instances and the arriero proxy itself are generated read-only entries, external APIs are editable entries with optional auth. Public requests start, load, preempt or evict a managed target as the scheduler plan demands before forwarding; external API targets forward without instance-management actions.

Companion documents: `docs/API_PROXY_PREEMPTION.md` (the context-switching scheduler and mid-request resume), `docs/API_PROXY_PIPELINES.md` (node-graph routing), `docs/API_PROXY_RESPONSE_CACHE.md` (the `cache` node), `docs/RESOURCE_MANAGEMENT.md` (memory residency vs compute contention), `docs/STATUS_LAYERS.md` (state vocabularies), `docs/ENGINE_ADAPTERS.md` (per-engine capabilities).

## Problem Shape

The primary case is a single scarce accelerator shared by multiple `llama-server` processes or router models:

- A background target can run long, low-priority work.
- An interactive target is usually idle, but must preempt the background target when a request arrives.
- Before preemption, the background target may need slot state saved.
- After the interactive target becomes idle, it can be unloaded and the background target can be loaded again.

The second expected case is API adaptation: accepting one API shape and forwarding a compatible or transformed request to a specific `llama-server` endpoint.

## Manager primitives the proxy drives

- `requestLlamaModelAction`: model `load`, `unload` and `reload`.
- `requestLlamaSlotAction`: slot `save`, `restore` and `erase`.
- `probeLlamaServer` and health summaries: current endpoint, model and slot diagnostics.
- `ProcessSupervisor`: process start, stop and restart.
- Probe streaming: server-side streaming from llama-server to the UI.

## Components

- Core proxy contracts in `packages/core`:
  - `ApiEndpointConfig`
  - `ApiProxyTargetRecord`
  - `ApiProxyRouteConfig`
  - `ApiProxyModelRecord`
  - `ApiProxyTargetRuntime`
  - `ApiProxySchedulerPlanRequest`
  - `ApiProxySchedulerPlan`
- Runtime collector in `apps/api/src/proxy/runtime.ts`:
  - resolves target endpoint IDs through the shared API endpoint catalog
  - derives managed target state from instance health summaries, `/v1/models` and slots
  - treats external API endpoints as ready for forwarding without process management
  - tracks idle time and last request time in process memory
  - merges persisted saved-slot ids from `data/proxy-runtime-metadata.json` (`proxy/runtime-metadata-store.ts`)
- Pure scheduler in `apps/api/src/proxy/scheduler.ts`:
  - `planApiProxyRequest`
  - `planApiProxyIdleMaintenance`
- HTTP helper functions in `apps/api/src/proxy/http.ts`:
  - upstream URL joining
  - request/response header filtering: hop-by-hop, `host`/`content-length`, the stream-resume
    session headers, and the client metrics-labels header `x-custom-labels` are never forwarded.
    The last one is SGLang's `--tokenizer-metrics-custom-labels-header` channel: it turns
    client-supplied strings into Prometheus label values with no verification, no length limit
    and no series cleanup, so through an open facade it is an attribution-spoofing and
    metrics-cardinality DoS channel. The proxy strips it deliberately — a renamed header on a
    managed instance is stripped too (`instanceMetricsLabelHeader` in
    `proxy/upstream-context.ts` → `stripHeaders` on the forwarder), KT preflight warns when the
    instance enables the whitelist, and per-consumer accounting belongs to request sources +
    traces instead. Revisit only by *stamping* the header server-side from the resolved request
    source, never by passing the client value through.
  - event-stream detection
- Protocol adapter helpers in `apps/api/src/proxy/protocol.ts`:
  - normalized public model request shape
  - protocol-specific error formatting
  - shared model lookup and enabled-model validation
  - transport marker for future HTTP JSON, SSE and WebSocket handling
- Gateway helper in `apps/api/src/proxy/gateway.ts`:
  - verifies that a published model is bound to a proxy target
  - builds a scheduler request plan for the bound target
  - returns protocol-specific diagnostics when the target is missing, blocked or not ready
  - forwards readiness actions to the executor when the caller sets `allowReadinessActions` (the live path does); without it, any action beyond `route-request` is a `target_not_ready` diagnostic — that mode is what `route-explain` and the admin previews use
- Forwarder in `apps/api/src/proxy/forwarder.ts`:
  - forwards ready OpenAI-compatible requests to the resolved target Base URL
  - applies endpoint auth headers for external APIs
  - rewrites the request `model` to the explicit target model, or to the managed instance's `impliedInstanceModelId` when the target model is null; without either, preserves the request model
  - resolves this override in `upstream-context.ts` for ordinary forwarding, resumable requests and resume keys, fusion branches, and token counting; managed targets keep `model: null` in configuration, and scheduler load/unload decisions continue to use the stored model
  - preserves upstream response status, headers and body stream
  - accepts either a root URL or a `/v1` API Base URL
- Public executor in `apps/api/src/proxy/public-executor.ts` — executes the full scheduler action
  set, one handler per action: `start-instance`, `wait-instance-ready`, `load-model`,
  `unload-model`, `stop-instance`, `save-slot`, `restore-slot`, `wait-model-ready`. Preemption,
  slot save/restore and unload are implemented, not rejected; a failed `restore-slot` is tolerated
  and the request proceeds with a cold cache.
- Durable configuration in files under `data/config/proxy/` (`proxy/config-files.ts` store; `proxy/repository.ts` + `proxy/endpoints.ts` CRUD):
  - `endpoints.json` (external-API definitions; API keys in `data/config/.secrets.json`, gitignored)
  - `models.json`, `targets.json`, `pipelines.json`, `sources.json`, `settings.json`
- Runtime state outside the config tree:
  - `data/proxy-runtime-metadata.json` — per-target saved-slot ids, an in-memory map with atomic write-through (`proxy/runtime-metadata-store.ts`); rebuildable, not git-tracked. `lastRequestAt` is memory-only.
  - SQLite `proxy_request_traces` (history, `proxy/traces-repository.ts`) and `proxy_response_cache` (rebuildable cache).
- One-time upgrades (`docs/MIGRATIONS.md`): `proxy/legacy-migration.ts` exported the former `api_endpoints` / `api_proxy_{targets,models,pipelines}` tables to the JSON files, and `0003-proxy-runtime-metadata-to-file` moved `api_proxy_runtime_metadata` out of SQLite.
- Admin UI, one tab per config layer inside the Proxy section (`web/src/ui/routing.ts`): Overview (`#/proxy` — topology, runtime snapshot, scheduler-plan preview, stats), Requests (`#/proxy/traces`), Models, Pipelines (canvas), Targets, Endpoints, Keys (request sources), Memory pools.

## External Protocol Facades

The external protocol surfaces are public and intentionally separate from admin `/api/*` routes:

- `GET /proxy/v1/models` and `GET /v1/models` list **visible** proxy models from `models.json`, each with a llama.cpp-router-style `status` object (see _Model visibility, serving, and `/v1/models` status_ below).
- `POST /proxy/v1/chat/completions`, `/proxy/v1/completions`, `/proxy/v1/embeddings` and `/proxy/v1/responses` validate the `model` field and return OpenAI-shaped errors.
- The same POST endpoints are also available under `/v1/*`.
- Files upload, listing, metadata, deletion, and content download are available under both `/v1/files` and `/proxy/v1/files`. These model-independent operations select an external OpenAI endpoint via `X-Arriero-Endpoint`, the configured `filesEndpointId` default, or automatically when only one is eligible; see [Files API](EXTERNAL_PROVIDERS.md#files-api).
- `POST /proxy/anthropic/v1/messages` and `POST /v1/messages` validate the `model` field and return Anthropic-shaped errors.

### Operation specs

Every model-based facade route registers an operation `{protocol, endpoint, routePath}`. Everything the proxy decides per operation kind — inbound body mode (`json` today; a multipart operation adds a `bodyMode` variant plus a reader in `protocol-endpoint.ts:operationBodyReaders`, which the compiler then forces complete), upstream path, response shape, prefill-resume eligibility, stream usage metering, prompt-progress injection, Anthropic→OpenAI translatability, count-tokens response scaling, whether a conversation can continue tool calls for continuation holds (`toolContinuation`, read in the row's response shape) — lives in one declarative table, `apiProxyOperationSpecs` in `proxy/protocol.ts`, read through `apiProxyOperationSpec(operation)`. The lookup is protocol-guarded and returns `null` for an endpoint it does not know (a version-skewed federation peer can send one via `/api/proxy/serve`); an unknown operation keeps flowing down the plain forward path until the missing upstream path answers `501 not_implemented`. Adding an operation kind — a future `images.generations` included — is a table row plus a route registration, never a scattered `operation.endpoint ===` branch.

Model-independent Files operations use `apiProxyFileOperationSpecs` in the same module for their methods, paths, and streaming body mode, with forwarding in `proxy/files.ts`. They share the source gate but bypass model routing and inference telemetry.

Generation endpoints run the full readiness plan for managed targets — start, load, wait, and where the plan calls for it evict or preempt a competitor — then forward. External API targets skip management and forward directly:

- `/v1/chat/completions`
- `/v1/completions`
- `/v1/embeddings`
- the same endpoints under `/proxy/v1/*`

Unknown models return the protocol-specific `not_found` error; a model whose serving is **disabled** (`enabled:false`) returns a non-retryable `409` `model_disabled` before any routing or autostart, with `x-should-retry:false` and the model's admin-set `blockedMessage` (default: `Model <id> is disabled by the administrator.`). It stays callable by name even when hidden, so it can be tested before exposure. OpenAI Responses (`/v1/responses`) forwards natively (llama-server implements it). Anthropic Messages (`/v1/messages`) is translated to OpenAI Chat Completions for non-anthropic upstreams via `packages/anthropic-openai-bridge` — see `docs/ANTHROPIC_OPENAI_BRIDGE.md`.

A known enabled model that is not bound to a proxy target returns a protocol-specific `503`. Contention does **not**: a request whose plan needs a competitor unloaded, a slot saved or an instance stopped executes that plan, and a request that cannot be satisfied yet queues on the compute-domain lease rather than erroring (`docs/RESOURCE_MANAGEMENT.md` § Contention hardening). `503` is reserved for a genuinely blocked plan — see `gateway.ts:arriero_proxy_plan_blocked` and the executor's `plan_blocked` timeout.

### Request sources and anonymous access

Every facade request resolves its `Authorization: Bearer`/`x-api-key` against the request-source registry (`proxy/sources.ts:resolveApiProxyRequestSource`) into `source` (key matched — carries the source's `enabled`/`blockedMessage` and stamps `trace.sourceId`/`sourceName` whether or not it is enabled, so blocked attempts stay attributable in traces), `unknown` (key matches nothing) or `anonymous` (no key). `apiProxyRequestGate(headers)` composes that resolution with the `allowAnonymous` policy into a rejection; it runs in `proxy/protocol-endpoint.ts` before the request body is read (so an unauthorized caller never gets its payload parsed, and auth errors precede `not_found` — anonymous callers cannot probe model existence, and rejected requests never touch the route chain or response cache) and on `GET /v1/models` and Files operations:

- A `disabled` source is **always** rejected with the source's admin-set `blockedMessage` (default: `Source <name> is disabled by the administrator.`), regardless of the anonymous policy.
- With `allowAnonymous:false` in `config/proxy/settings.json` (`proxy/settings.ts`, `GET`/`PATCH /api/proxy/settings`, toggle on `#/proxy/sources`), `anonymous` and `unknown` requests are rejected too; only configured active source keys pass. Their messages are the admin-set `anonymousBlockedMessage` / `unknownKeyBlockedMessage` settings (empty = built-in defaults), edited next to the toggle on `#/proxy/sources`. The default (`allowAnonymous:true`) keeps the original labeling-only behavior — unknown/missing keys pass through as anonymous.

Every gate rejection uses status `423` with error `type` `permission_error` — never `401`/`authentication_error`, which Claude Code misclassifies as expired authentication, opening its login flow and retrying. Rejected requests keep `trace.sourceId`/`sourceName` but no `modelId` — the body is never read. Rejections are shaped per facade by the adapter `authError` hook: OpenAI-shaped `{error:{type,code,message}}` and Anthropic-shaped `{type:"error",error:{type,message}}`. Codes: `arriero_proxy_source_required` (missing key), `invalid_api_key` (unknown key), `arriero_proxy_source_disabled` (blocked source). Rejected model-based requests are still recorded as traces (status 423) and count in stats. Node-to-node delegation (`/api/proxy/serve`) bypasses this gate — the source policy applies on the entry node that faces the client; the entry's resolved source travels in the serve payload's `origin` and is stamped into the owning node's trace and in-flight entry, so the peer's Request history attributes delegated calls (`docs/FEDERATION.md` § Remote-request telemetry depth).

## Model visibility, serving, and `/v1/models` status

A proxy model carries two independent control flags in `config/proxy/models.json`:

- `visible` — listed in `GET /v1/models`. Hidden models (`visible:false`) are absent from the catalog but **remain callable by name**, so a freshly-created model can be tested before it is exposed to consumers.
- `enabled` — serves requests. With `enabled:false` the model is **disabled**: every request short-circuits with a `409` `model_disabled` and `x-should-retry:false` before routing/autostart, regardless of visibility. `blockedMessage` carries optional operator guidance such as the reason, expected restoration time or replacement model; an empty value uses the default message.

`GET /v1/models` mirrors llama.cpp router mode by attaching a per-model `status` to each listed entry:

```json
{ "id": "my-model", "object": "model", "owned_by": "arriero",
  "status": { "value": "loaded", "active_requests": 2, "queued_requests": 0,
    "available_slots": 2, "held_slots": 1, "slot_pool": "instance:qwen" } }
```

Two orthogonal axes:

- **Load** (`status.value`) is aggregated over the model's route leaves (the target(s) a direct route or pipeline resolves to): `unloaded` / `loading` / `partial` / `loaded` / `failed`, plus `disabled` which overrides when `enabled:false`. A direct-target model only ever reports the llama.cpp set — `partial` needs ≥2 leaves. Internal pipeline structure is never exposed, only the aggregate.
- **Work** is `active_requests` (dispatched to a target) and `queued_requests` (accepted by the proxy, waiting on a domain lease / autostart). Independent of the load axis — a model can be busy while only partially loaded.

The status is derived from a short-TTL (2s) cache of the proxy runtime snapshot (`getCachedApiProxyRuntimeSnapshot`), so `/v1/models` stays read-only and cheap and never triggers autoload. Derivation lives in `proxy/model-status.ts`.

`status.available_slots` is an arriero extension for clients that prefer another model when
capacity is low. It is a nonnegative integer or `null` (unknown). For a route with one target,
it exposes that target's `availableSlots` from `/api/proxy/runtime`; multi-target routes,
endpoint-routed models, and external providers return `null`. Disabled models and targets that are known to be stopped,
loading, failed, or sleeping have zero immediately available slots.

Capacity comes first from a valid llama `/slots` response, then `/props.total_slots`, the
instance's logged slot count, or an explicit engine concurrency argument. The owning node publishes
that argument-derived limit as `InstanceHealthSummary.configuredLimit`, so the same fallback works
for federated vLLM, SGLang and KTransformers targets without a local `Instance` record. Missing limits
and summaries from older peers default to `null`; local instances can still fall back to their args.
Configuration drift disables the argument fallback; router presets do not supply a per-model fallback. Occupancy
uses the larger of observed upstream processing slots and tracked active proxy requests,
then subtracts queued proxy requests as already committed demand. Requests are grouped by slot
pool: the instance, across all targets and public model names sharing it, including
pinned/delegated serve requests. A llama.cpp router instance (`--models-preset`, or `/props`
`role: "router"`) gives each model child its own slots, so its pool is the instance plus the
target's upstream model; demand whose model is unknown there — pinned/delegated serve requests,
endpoint-routed requests, model-less targets — counts against every model pool of the router
(`proxy/target-availability.ts:targetSlotPools`). Two mechanisms keep an agent session's slot
counted between its model calls:

- **Tool continuation hold.** A successful response that ends in client tool calls — OpenAI
  `tool_calls`, Anthropic `tool_use`, Responses output items with a `call_id`, streamed or not —
  holds one slot of its instance until the request carrying those results arrives, matched by
  `tool_call_id` / `tool_use_id` / `call_id` within the same request source (an id-less hold is
  claimed by that source's next tool-result request), or until `continuationHoldMs` passes
  (`config/proxy/settings.json`, default 60 s, `0` = off). The hold keys on the protocol, not on
  client headers, so rag-manager agents, Claude Code and Codex are covered alike; holds live
  per node in `proxy/inflight.ts`. The operation-spec flag `toolContinuation` marks the operations
  whose tool results and tool calls are read in the row's `responseShape` (`proxy/tool-calls.ts`);
  `messages.count_tokens` carries a conversation but never continues one. The 60 s default
  covers every tool gap of the rag-manager sessions in the workload index (median 0.2 s, p95
  3.5 s, max 120 s when chosen); a gap after a final answer is a human turn, so nothing is held.
- **Release cooldown.** The estimate also holds the highest number of simultaneously dispatched
  proxy requests in the preceding **2 seconds**, covering quick sequences without tool calls
  (context compaction then the next turn, title requests).

The estimate uses the larger of this recent peak and current occupancy plus queued demand plus
holds; successive non-overlapping generations therefore reuse the same cooldown slot instead of
accumulating reservations. The window follows actual dispatch/completion times, independently
of status polling, and excludes requests cancelled before dispatch. A drop in concurrency frees
capacity after two seconds, visible on the next runtime snapshot refresh (the public cache can
add up to 2 seconds). Holds and the cooldown affect only `available_slots` / `availableSlots`:
activity counters and scheduler admission continue to use current requests, while the queue
lets continuations go first (`docs/API_PROXY_PREEMPTION.md` § Compute-domain coordinator).
Ended requests retained for display beyond the cooldown do not consume capacity.

`status.held_slots` counts the holds on the pool, and `status.slot_pool` is an opaque, stable key
of the pool whose slots are counted — equal for every public model name and target drawing from
it — so a client choosing several models at once (an arena pair) can tell when they draw from one
pool. Both are `null` whenever `available_slots` is. Without native slot telemetry, this is an estimate based on
traffic seen by this manager; remote engines without capacity telemetry or a reported configured
limit remain unknown. The result shares the runtime snapshot cache and is advisory,
not a reservation or a guarantee of scheduler admission. A background client can keep a soft
reserve of one slot by choosing the model only when `available_slots > 1` and
`queued_requests === 0`, using its fallback model when availability is `null`.

This `value` is the public **L4** layer — a frozen, llama.cpp-router-derived external contract. The internal target/instance/process status layers it is computed from, and the boundary adapter (`leafLoadFromTargetState`) that translates internal `ready`/`error` into the public `loaded`/`failed`, are documented in `docs/STATUS_LAYERS.md`.

## Admin Diagnostics

The admin API exposes the proxy's internal state read-only:

- `GET /api/proxy/runtime` returns a runtime snapshot for configured proxy targets.
- `POST /api/proxy/plan` returns the scheduler plan for either an incoming request or an idle-maintenance pass.
- `GET /api/proxy/stats?hours=` returns hourly request counters (requests/errors/tokens/genMs/rate, per-model breakdown + totals, incl. `cacheHits`) from the Observer `proxy/stats.ts`. `requestsWithTokens` exposes the share of requests that carried usage. Counters live in memory but are reseeded at boot from the last 24 h of persisted traces. Metering coverage is described under **Telemetry** below.
- `GET /api/proxy/traces` returns persisted per-request `ApiProxyRequestTrace` records (model → route → target → scheduler actions → usage → outcome), newest first. The query is validated by the core `ApiProxyTraceListQuerySchema` (invalid values → 400). Filters: `from=`/`to=` (inclusive ISO time range), `modelId=`, `sourceId=`, `targetId=`, `protocol=`, `endpoint=`, `ok=true|false`, `status=`, `errorCode=`, `cache=hit|store|coalesced|none`, `resumed=`, `stream=`, `translated=`, `hasFiles=true|false`
  (any capture artifact attached), `fileKind=` (a specific artifact kind, e.g. `capture-request`),
  `minDurationMs=`. Pagination: `before` is an `at`-cursor, `limit` is clamped to 500; `withTotal=true` additionally returns `total` — the count of rows matching the filter regardless of pagination (requested only for the first history page, so polling consumers skip the COUNT).
- `GET /api/proxy/traces/facets` returns distinct filter values with occurrence counts over the whole history (models, sources, targets, endpoints, protocols, statuses, error codes, capture-artifact file kinds; sources/targets carry a display `name` from the dedicated `source_name`/`target_name` columns) plus `retentionDays` — used to populate the Request-history page (`#/proxy/traces`) filter dropdowns and retention caption.

These admin endpoints are read-only with respect to llama-server. They do not start or stop instances, load or unload models, save slots, restore slots or forward user traffic. The stats/traces views are populated as a side-effect of served public traffic; the endpoints themselves only read the Observer and the trace history.

## Telemetry

In-flight entries follow the request lifecycle, not token progress. A queued
request or an open response remains visible and controllable through arbitrarily
long pauses, including agent tool execution and SSE keepalive-only traffic.
`runWithProxyTrace` ends its entry when the request settles; streaming responses
defer this until body completion, failure or cancellation. The registry removes
only ended entries, after a 15-second display retention period. Transport and
[stream idle timeouts](API_PROXY_STREAM_HEALTH.md#idle-timeout) still terminate
requests through their normal lifecycle; monitoring does not infer disconnection
from missing model output.

Every request emits an `ApiProxyRequestTrace` recorded by the Observer `proxy/stats.ts`: in-memory hourly counters keyed off `trace.at` (reseeded at boot from history) plus a persistent trace history in SQLite `proxy_request_traces` (`proxy/traces-repository.ts`) — one row per trace with indexed filter columns (`at`, `model_id`, `source_id`, `target_id`, `ok`, …), a denormalized `file_kinds` JSON array holding the trace's distinct capture-artifact kinds (queried via `json_each`, since `files` itself lives only inside the trace JSON) and the full validated trace as JSON, re-parsed with `safeParse` on read so schema evolution self-heals by dropping incompatible rows. Retention is 30 days, enforced at boot and by an hourly unref'd background loop (`startApiProxyTraceRetentionLoop`, wired in `apps/api/src/index.ts`) so the prune never runs on a request path; the prune pass also deletes `data/proxy-requests/` capture-artifact directories older than the same cutoff (by the timestamp embedded in the directory name, so orphaned artifacts are swept too). Tokens and rate are metered on **both** the resumable path and the plain forwarder, via `proxy/usage-meter.ts`:

- **Non-stream** parses the final JSON. The exception is a managed `chat.completions`/`messages` request whose client asked for non-stream: it still forces `stream:true` upstream and rebuilds the buffered reply (`resumable-forward.ts:consumeResumableSse` + `finalFromState`), so live monitoring (TTFT, thinking, prefill) works. That force is skipped on `n>1`/logprobs and for external or translated targets, where the rebuild would not be faithful.
- **Streaming** tees frames as they pass. OpenAI streaming injects `stream_options.include_usage` and strips the synthetic usage chunk again when the client did not ask for it.
- **Translated Anthropic streams** skip the meter entirely and report telemetry from the bridge emitter's `extensions` side-channel inside the translation transform (`docs/ANTHROPIC_OPENAI_BRIDGE.md`), so their streaming stats are recorded deferred at stream end rather than per frame.

SGLang omits `usage.prompt_tokens_details` when no prompt tokens were cached,
even with `--enable-cache-report`. For managed SGLang chat/completions (including
translated Anthropic messages), trace metering interprets an absent cache-read
count as zero only when prompt usage was received and the open process run's
launch snapshot contains that flag (the engine descriptor's
`proxy.cacheReportArg`, `docs/ENGINE_ADAPTERS.md`). Editing instance arguments
without restarting does not change this interpretation. Explicit cache counts are preserved;
external endpoints, missing launch snapshots, and responses without prompt usage
remain unknown. Request History can then display `0 / N` for a cold prompt using
its existing fresh-token calculation. This normalization affects newly recorded
traces, not upstream response bodies or previously stored history.

vLLM can report native per-request decode time as `metrics.generation_time_ms`
when started with `--enable-per-request-metrics` (requires a supporting version
and statistics logging). The proxy reads it from JSON responses, final Chat
Completions usage chunks, and Responses `response.completed` events. It computes
Rate from completion tokens and that decode interval, excluding queue and prefill;
vLLM's `metrics.tokens_per_second` includes prefill and is not used for this column.
No server flag is injected automatically. Missing or invalid timing values fall
back to the stream estimate below; reported zero decode time remains unknown.
See [vLLM per-request metrics](https://docs.vllm.ai/en/latest/features/per_request_metrics/).

Managed SGLang and vLLM opt into an estimated streaming generation rate through the
engine descriptor's `estimateStreamRate` capability. The shared stream inspector
measures the interval between the first and last output-bearing network reads
(text, reasoning, or tool-call name/arguments), excluding startup/prefill and
trailing finish/usage delays. Final reported completion tokens divided by that
interval produce the estimate. Network buffering and multiple tokens per chunk
make this approximate; it is not an engine decode benchmark. All frames within
one read share a timestamp, so a fully buffered response has no measurable
interval. An estimate requires more than one reported completion token, a positive
rounded interval, a valid terminal, and no malformed chunks. Multi-choice,
logprob, and continuous-usage requests are excluded.

Server timings take precedence. Only trace conversion turns the observed interval
into `usage.genMs` and `ratePerSecond`, marking `rateSource: "proxy"`; reconstructed
client responses never receive invented engine timings. Request History displays
these rates as `≈ … t/s` with an explanatory tooltip, and delegated traces retain
the marker. The same inspector covers OpenAI SSE, translated Anthropic SSE and
managed non-stream chat requests buffered from upstream SSE. Actual JSON upstream
responses without timings remain unknown. Aggregate statistics include estimated
generation times along with server measurements. Existing history is unchanged.

Reported usage is retained independently of HTTP success: JSON error responses
are metered before protocol translation, and buffered streams keep the counts
already observed when they fail or are cancelled. Recent requests and request
history display those token and prompt-cache counts on failed rows too. HTTP
errors without usage leave those measurements unknown; the proxy does not infer
them from the request text or the HTTP status.

Two trace fields carry the decision/failure evidence. `schedulerActions` persists the scheduler's full action objects (`type`, `targetId`, `instanceId`, `model`, `slotId`, `reason`) from the admission plan, so "why was this model evicted" survives with the request that caused it. Rows written before 2026-08-08 stored bare action-type strings; the trace schema keeps a legacy string arm that normalizes them on read into action objects whose evidence fields are `null`, and that arm exists only for those old rows — removable after 2026-09-07, the 30-day retention horizon. `errorCode` stores the structured diagnostic code of a failed request — the `arriero_proxy_*` codes from `proxy/protocol.ts` plus the auth-gate codes, assigned at the choke point where a diagnostic becomes the trace's error (`protocol-trace.ts:traceDiagnosticResponse`, with `protocol-trace.ts:applyTraceDiagnostic` for the resumable paths that answer with a rebuilt final body) — or `client-abort` when the client hung up first. For an upstream HTTP error, `errorMessage` is the upstream's own message (`protocol-trace.ts:upstreamErrorText`, reading nested `error.message`, string `error` or the flat `message` of SGLang/KTransformers bodies through the bridge's `openAiErrorMessage`), or the first 500 characters of the raw body when it carries none; fusion branch failures quote the same text.

The `cache`-node response store is managed out of band via `GET` / `DELETE /api/proxy/cache` (size / clear); see `docs/API_PROXY_RESPONSE_CACHE.md`.

## Scheduler Model

The scheduler is deliberately side-effect free. It receives a snapshot of targets and returns an ordered action list; `proxy/public-executor.ts` is the only place that turns those actions into real operations:

- `start-instance` -> `ProcessSupervisor.start`
- `wait-instance-ready` -> health polling
- `save-slot` -> `requestLlamaSlotAction(..., "save", slotId, ...)`
- `restore-slot` -> `requestLlamaSlotAction(..., "restore", slotId, ...)`
- `unload-model` -> `requestLlamaModelAction(..., "unload", model)`
- `stop-instance` -> `ProcessSupervisor.stop`
- `load-model` -> `requestLlamaModelAction(..., "load", model)`
- `wait-model-ready` -> `/health`, `/props` or `/v1/models` polling
- `route-request` -> HTTP forwarding layer

The planner intentionally does not decide how long to poll, how to name slot save files or when saved-slot metadata should be updated. Those belong to the executor and persistent proxy state.

## Engine capability gating

Lifecycle actions and llama-specific forward-path features are gated on per-engine capabilities instead of assuming every managed target is a llama-server (`docs/ENGINE_ADAPTERS.md` defines the descriptor):

- **Plan input** — `ApiProxyTargetPlanInput.capabilities` carries `{modelLoadUnload, slotSave}`, populated by `buildApiProxyPlanRequest` from `proxyEngineGates(instance)` (`proxy/engine-capabilities.ts`; `null` instance ⇒ all false). The Zod default is `{true, true}` (llama-equivalent) so parsed fixtures keep today's behavior, but the inferred output type requires the field, forcing any new constructor to decide explicitly. The scheduler stays pure: `save-slot`/`restore-slot` require `slotSave`, and the unload split becomes `model && modelLoadUnload ? unload-model : stop-instance` (an engine without per-model unload falls back to stopping the process); `load-model`/`wait-model-ready` require `modelLoadUnload`, so `load` degrades to plain `start-instance` from `stopped`/`unknown` and to a `stop-instance` → `start-instance` restart cycle from `unloaded`. The executor needs no changes — it only runs actions the planner emitted, and `saveSlot`/`restoreSlot`/`unloadModel` callbacks are already optional.
- **Forward path** — `ApiProxyUpstreamContext.engine` (a `ProxyEngineGates`) is computed once per request in `resolveApiProxyUpstreamContext`. `streamResume` gates stream-session registration (see `docs/STREAM_RESUME.md`); `sseTimings` gates `return_progress` injection, prefill-progress wiring, and slot-tracker correlation (llama.cpp SSE extensions — on engines without them the metrics simply stay null, which is also today's graceful degradation for externals).
- **Concurrency and eviction** — `parseInstanceConcurrencyLimit` dispatches from the descriptor concurrency id (`--parallel`/`-np`, the smaller of vLLM `--max-num-seqs` and `--max-num-active-seqs`, or SGLang `--max-running-requests`). Persisted instance eviction policy further narrows a target's configured `preemptible` flag: `never` is immovable, `idle-only` is evictable only after active requests drain, and `preemptible` permits request-lease preemption. Descriptor `streamResume:false` also gates the mid-request resumable path itself.
- **Deferred seams** — cross-node delegation still injects `return_progress` before the sending node knows the remote engine (harmless; the delegate payload should carry capability flags); `stateFromHealth` in `proxy/runtime.ts` is the single spot where per-engine health→state mapping would plug in. The force-answer reasoning tail lives in `proxy/force-answer.ts` (`<think>` delimiters); reasoning-tag conventions are a property of the model, not the engine, so its eventual home is a per-model option.

## Request hot path: scheduling vs diagnostics snapshots

`getApiProxyRuntimeSnapshot` feeds the planner and the UI. Requests to resident models use background health readings so a slow peer cannot delay them. Before a swap, the executor verifies the memory it needs.

- `purpose` — `"scheduling"` and `"listing"` skip the network start-preflight (`getInstanceHealthSummary({checkStartAvailability:false})`: no port-availability bind, no rpc-worker RTT) and read remote-target health cache-only; `"diagnostics"` (default) computes full live health (preflight, logs, swap, numa, live remote) for the admin dashboard / `/api/proxy/runtime`. All feed the same `buildApiProxyRuntimeSnapshot`, so there is one `state` derivation. Only the planner uses `"scheduling"`, which also leaves queued requests out of the activity counts and adds loaded router models without a local target. The public listing endpoints (`/v1/models`, `/api/public/status`) only need each target's `state`, so they use `"listing"` + `"cached"` — an infrequent probe must not pay a live multi-instance health fan-out (~1.6 s → ~4 ms).
- `residency` — `"cached"` reads per-instance scheduling health from `proxy/instance-health-cache.ts`; `"live"` (default) recomputes and writes the cache. The per-request initial plan context (`serveResolvedTarget` → `buildApiProxyPlanContext`) and the public listing endpoints (`getCachedApiProxyRuntimeSnapshot`, a 2 s memo over the listing snapshot) use `"cached"`; the executor's re-fetch after a start/load, fusion, idle and route-explain stay `"live"` so the executor observes its own actions. A live request plan waits for the requested instance. After 250 ms it can use a neighbor's last known health for the same process. A cache miss still waits for the probe.
- Swap verification — only a probe started during the current swap check can release a router's draw. An earlier probe can return an empty list after a direct client has already loaded another model. If the router's last reading already accounts for its full draw, a slow probe can fall back to that reading after 250 ms.
- Reading validity — a model load or unload clears that instance's cached health. Each reading records when its probe began and which process it describes. A scheduling snapshot is read again, up to three times, when an instance's process changed or a model was loaded or unloaded during the read.

Before each eviction step, the executor checks the selected instance's current leases across aliases. For llama-server it also reads a fresh `/slots` response, scoped to the model with `autoload=false` for a router unload. Only a nonempty list of explicitly idle slots permits the action. Busy, missing, disabled or unreadable slots exclude the candidate for this pass. The scheduler can choose another resident or wait and retry. Idle maintenance applies the same check before saving slots, unloading a model or stopping a process. Engines without native slot reporting rely on proxy activity and cannot detect clients that bypass the proxy.

During execution, the resource ledger keeps the memory of a running neighbor whose readiness is uncertain. The scheduler accounts for ready residents itself and releases a router's draw once none of its models is loaded. A loaded model without a local target still counts (`proxy/router-residents.ts`, `docs/RESOURCE_MANAGEMENT.md` § Mandate & occupancy).

`startApiProxyRuntimeReconcileLoop` (~1s) keeps the residency cache and the remote-health cache warm and leaves a slow instance probe running in the background. On immediate admission, `buildApiProxyPlanContext` shares one snapshot across gateway, lease and readiness. Queued memory requests share a periodic refresh, and preemption retries rebuild the preview. Server-generation timing enrichment (`applyServerGenerationTiming`, sourced from llama-server log lines) is deferred off the response via `recordTraceWithDeferredTiming` and never blocks the client. Net effect: a ready local target proxies within ~15 ms of hitting the instance directly, flat in the number of targets / remote nodes / rpc workers.

See `proxy-latency` commit series and `docs/STATUS_LAYERS.md` (L2/L3) for the state derivation reused here.

## Benchmark reservation

A replay benchmark run (`docs/BENCHMARK.md` § Replay) measures an instance directly, so the proxy
stays off it for the run (`apps/api/src/proxy/run-reservation.ts`). The gate sits beside the
self-update drain (`docs/STREAM_RESUME.md` § Self-update drain) and differs in scope: the drain
refuses every request, a reservation only those bound for the reserved instances.

- **Scope** — the benchmarked instance plus every instance drawing from one of its pools
  (`apiProxyReservationScope`). A running configured server counts with the draws it was launched
  with, the benchmarked instance with its current ones, because the replay restarts it; `GET /api/benchmark/reservation-preview` lists them with the proxy
  targets that will refuse. External endpoints are never reserved. A target maps to its instance
  through its endpoint id, the ephemeral `serve:` and `endpoint:` targets included
  (`proxy/target-instance.ts:apiProxyTargetInstanceName`, shared with the slot estimate).
- **Admission** — `serveResolvedTarget` checks the resolved target right after routing, before
  autostart and the lease, and `executeApiProxyModelSubRequest` checks every fusion panel. Both
  answer with the `arriero_proxy_instance_reserved` diagnostic: HTTP 503, `Retry-After` from the
  run's expected end, and a protocol-shaped error naming the run (`apiProxyReservationDiagnostic`).
  The token counter reports a reserved instance as unavailable, so the counting node's
  `onUnavailable` setting decides.
- **Drain and exclusion** — `reserveApiProxyInstances` closes admission immediately.
  Requests and Fusion branches already in the queue may still need to unload a neighbor
  to finish. The scheduler checks whether idle unloads due by the drain deadline
  would free enough memory for each queued or suspended request. The queue still
  waits for the actual unloads. If nothing runs on the pool and a request stays
  blocked for 3 s even with those unloads, it receives the same
  `arriero_proxy_instance_reserved` answer with `Retry-After`.
  Once they drain, the benchmark takes the maintenance lease over the reserved
  domains. If eviction or idle unload displaced the benchmark model, the proxy replans
  against current residents and restores it before pinning the instances for the run.
  A router model is restored even when it has no local target. Only eligible idle
  neighbors may be evicted. If the model still does not fit after 3 s, which covers a
  slot that an engine reports as busy a little too long, the run fails and releases
  the reservation. A drain timeout identifies the requests still active.
  The run releases its in-memory reservation on every exit path. A manager crash drops
  it together with the run.

## External providers

Connecting an external provider does not use the `target` layer. An endpoint is the upstream connection (base URL + profile + one optional key); a model routes straight to it via `routeTo: {type: "endpoint", endpointId, upstreamModel}`, and a `passthrough: true` endpoint exposes its whole catalog by name with no per-model record. Both resolve to a synthetic, non-persisted target (`proxy/external-target.ts`) so the gateway/lease/forwarder path is unchanged. Endpoint auth is a single key (stored `apiKey` XOR `apiKeyEnvVar`) with profile-derived placement and an `extraHeaders` record — no auth-type enum. Full details, including the `modelFilter` glob semantics and the `/models` catalog merge into `GET /v1/models`, are in `docs/EXTERNAL_PROVIDERS.md`.
