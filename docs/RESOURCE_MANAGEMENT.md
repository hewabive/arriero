# Resource management

`arriero` schedules models onto scarce hardware. Resources split into **two
orthogonal axes** — conflating them was the original design mistake (the old
`resourceGroupId` treated "won't fit together" and "only one at a time" as the
same thing).

|  | Memory axis (residency) | Compute axis (contention) |
| --- | --- | --- |
| Nature | quantitative capacity | competition for time among already-resident models |
| Question | "does it fit? who do we evict?" | "who computes now, who waits?" |
| Levers | start/stop/load/unload + slot save/restore | hold back dispatch / abort+retry |
| Timescale | seconds (load/unload is expensive) | per-request (cheap) |
| Owner | the manager (proxy is one consumer) | the proxy |

The memory axis is a manager-level concern so it also guards **manual** instance
starts, not only proxy-driven autostart. The compute axis is purely a proxy
request-ordering concern.

## Memory model

### Pools

A **memory pool** is a quantity of bytes with a capacity and a reservation. v1
populates one pool per detected GPU (VRAM) plus a single aggregate `host` pool
(RAM). `budget = capacityBytes - reservedBytes`; `reservedBytes` is the operator's
carve-out for the OS, games, and headroom.

Pools live in file-backed config `data/config/resources.json`
(`apps/api/src/resources/repository.ts`, in-memory cache + atomic write-through)
as **declarations**, not measurements: a tracked pool carries its identity
(`id`, `kind`, `deviceRef`), the operator's `reservedBytes` intent, and either
`autoCapacity: true` with `capacityBytes: null` or a manual `capacityBytes`.
The effective capacity of an `autoCapacity` pool is resolved from detected
hardware (`system/resources.ts`: NVIDIA NVML + `/proc/meminfo`) at **read
time** (`listMemoryPools()`), so the tracked file is host-neutral — the same
tree serves similar hosts through one config-git origin, and nothing at runtime
writes capacities back. On first run `ensureResourcePoolsScaffold()` declares
one pool per detected GPU plus the `host` pool; a GPU detected later is
surfaced as *undeclared* (`GET /api/resources` → `undeclared`, the "Declare
pool" button on `#/resources`, `POST /api/resources/pools`) and joins
`resources.json` only through that explicit action — runtime never dirties the
tracked tree on its own. A legacy stored capacity on an auto pool is nulled by
the store's read normalization and the boot normalizer rewrites the file once.

A gpu pool whose `deviceRef` no longer matches a detected device is surfaced
with a derived `orphaned` flag (`listMemoryPoolsWithStatus`) and resolves to
**zero effective capacity** — an absent device contributes no budget, so
admission and the proxy eviction planner never schedule against phantom
memory; a draw on a *missing* pool is reported as such by preflight
("not declared in resources.json on this host"). The flag is computed at the
API read boundary, never persisted, and set only when NVML reports the device
list authoritatively (`ready`/`no-devices` states) — a driver failure must not
mark live pools orphaned. `DELETE /api/resources/pools/:id` (and the Delete
button on `#/resources`) removes a pool only when it is orphaned and no
instance declares a draw on it.

The API loads `libnvidia-ml.so.1` through Koffi and keeps one NVML session for
the lifetime of the process. Static device identity is read once, live GPU
metrics are cached for three seconds, and per-process VRAM is cached separately
for two seconds. `nvidia-smi` is not spawned or required.

### Draws

An instance declares its footprint as a list of draws (`InstanceMemoryDraw`:
`{ poolId, bytes }`) on its config record. Multi-pool draws are first-class so
tensor-split (`{gpu0, gpu1}`) and partial offload (`{gpu0, host}`) model cleanly.
An empty `memory` means "footprint not declared" — such an instance is not counted
against any budget and capacity checks are skipped for it. Auto-derivation from
launch args / observed `InstanceMemoryLayout` is a later step; today declarations
are hand-authored (assisted by the suggested sizes the UI can surface).

### Ledger

The capacity math is a pure, side-effect-free pair in `@arriero/core`
(`buildResourceLedger`, `checkDrawAdmission`) so the manager (preflight) and the
proxy (eviction planning) share one definition. `apps/api/src/resources/ledger.ts`
counts the declared draw of each `starting`, `running` or `stopping` instance.
An operator stop keeps the draw until the supervisor confirms exit.

## Compute model

A **compute domain** is a set of execution units that contend. Domains are **not**
a separate config entity: a managed target resolves to an instance, and **every
memory pool it draws from is a compute domain** — a GPU VRAM pool is that GPU's
compute, the `host` pool is CPU compute. A split instance (gpu + host draws)
occupies several domains at once and is arbitrated on each.

CPU contention is arbitrated exactly like GPU contention (the per-domain priority
queue below). The v1 simplification (the draw model does not yet parse
`--n-gpu-layers`): an instance is assumed to compute on every pool it declares a
draw on, so a fully GPU-offloaded instance should declare only its VRAM draw —
declaring host overhead would take a (mostly harmless) CPU lease. Precise
CPU-vs-GPU compute attribution arrives with draw auto-derivation from launch args.

## Mandate & occupancy

The proxy shares the machine but only moves what it has a mandate over. It must
_see_ the full pool occupancy (the ledger sum of every resident instance's
declared draw) yet may only _evict_ a subset. Occupancy splits into three tiers:

- **Immovable** — a resident instance with no proxy target (router preset,
  manually started, or a non-arriero process). Counts against the budget;
  the proxy never unloads it. If it blocks a request, the proxy waits.
- **Protected** — a proxy target with `preemptible:false`. The proxy may start
  and route to it, but never evicts it for another request. Counts; also a
  reason to wait.
- **Preemptible** — a proxy target with `preemptible:true` and lower priority
  than the requester. The only tier the proxy moves (unload + slot save/restore),
  in priority order.

Another node or a direct client can load a router model that has no local target.
It takes the highest priority among the router's local targets and counts as
preemptible only if all of them are. The proxy unloads it once idle, before it
starts a replacement.

"Given to manage" = a proxy target exists for the instance. Target
`preemptible` is an upper bound: the persisted instance policy can reduce it to
`never`, or to `idle-only` while active requests are present. The same ledger numbers feed both the manager's
passive manual-start admission (warn/block, moves nothing) and the proxy's active
planning (evict the preemptible tier).

Truly-external usage (a game, a foreign process — not a arriero instance)
never enters the ledger; the static `reservedBytes` is the only buffer against it
in v1 (live NVML subtraction is a v2 concern).

For a blocked request the proxy checks whether the target would fit by itself
in every pool, after reserves. A missing target, an error state or a draw above
that budget fails immediately with HTTP 503. If only other residents prevent
the fit, the request waits without holding a slot. Its priority and enqueue time
survive plan refreshes. When an instance finishes its last leased request, queued
loads must recheck the fit before taking a lease. A cold start or maintenance
can change residency, so the queue discards probes that began before either
finished. Short requests to an already resident model can share an ongoing probe.
A neighbor that is starting, stopping or unresponsive keeps its declared memory
and is unavailable for eviction. A running router can release its draw when a
fresh probe confirms that no model is loaded.
A shared refresh every 500 ms also picks up changes in usage and budgets made
outside the proxy. A protected resident with no
idle timeout can block a request until an operator frees memory or changes the
budget. The client can disconnect while waiting.
An operator can also use **Cancel** on the queued request. The proxy records
HTTP 499 and removes that request without starting the model or sending it upstream.
The proxy records the plan at admission and verifies the swap again before eviction.
The lease tracks only the evictions still pending. Once a displaced instance reloads
alongside the stream, its requests can run without waiting for that stream to end.

Queued and suspended requests count as demand. Only live holders, other active
requests and engine probes establish that a resident is busy. An engine can still
report a slot as busy when its probe began before the lease ended or within 500 ms
after. The queue attributes that slot to the finished request, so a starved swap
keeps its place ahead of refills. A configured idle
timeout can unload a resident even if another model is waiting for the pool.
Idle maintenance still checks for live leases and requests across aliases.
During release activation, queue refreshes and idle timeouts on pools with
waiters can continue until the existing requests drain.

## How the axes drive the proxy

- **Memory (scheduler):** the scheduler does quantitative fit
  (`apps/api/src/proxy/scheduler.ts`, `planMemoryEvictions`). If a target's declared
  draw fits the per-pool headroom (`budget − usedByOthers − kept residents`), just
  start/load. If not, greedily evict residents of the contended pools — **idle**
  ones first (`preemptible`, priority ≤ requester), then, when `allowBusyEviction`
  is set, **busy** ones (`preemptible`, priority < requester, surfaced as
  `preemptTargetIds`) — until it fits, else the request queues (`ok:false`). The
  fit pass is **inert until draws are declared** (empty `memory` ⇒ skipped).
- **Compute (coordinator):** the `ComputeDomainCoordinator` is keyed on the
  compute domains a request draws from (gpu **and** host pools). A new request of
  priority `P` waits while any in-flight request of priority `> P` runs on a shared
  domain; equal priorities run concurrently (the GPU or CPU time-slices). In-flight
  lower-priority requests are **not** interrupted for the compute axis — only new
  dispatch is held. The `decide()` policy (`proxy/domain-admission.ts`) folds this
  hold together with the memory plan, so an ordinary admission either admits
  concurrently or queues. A waiting request also holds back strictly lower priorities:
  on the instances it has to displace, and on all its domains while it rechecks
  the fit. Only a Fusion branch can also preempt a busy preemptible
  lower-priority holder (abort → slot save → swap → resume).
- **Benchmark replay (maintenance lease)** closes admission to the benchmarked instance
  and its pool neighbors first. Existing requests can finish their swaps, including
  those waiting for an idle unload due within the drain timeout. The run then
  takes `tryAcquireMaintenance` over those domains, restores the benchmark model if
  displaced and pins the residents for the measurement
  (`docs/API_PROXY_FOUNDATION.md` § Benchmark reservation). An instance
  without draws has no domain, so only it is reserved and the run warns that its neighbors are
  unknown.

Without memory draws the proxy skips compute arbitration. A configured OpenAI
server can still enforce its own per-instance concurrency limit across aliases
and Fusion branches. These slots do not enable preemption or stream reconstruction.
The proxy waits for a process it evicted or stopped as idle to exit before starting a replacement.
A router can unload a model and keep its process running. Its draw covers the whole
process, so any loaded model holds it.

What Phase 3 added is **arbitration**: the multi-holder,
individually-preemptible, priority-gated domain gate that lets fitting models
coexist, holds low priority behind high, and preempts a busy resident to reclaim
memory — uniformly across GPU and CPU domains.

## Contention hardening (GPU context-switch thrash)

Symptom (real): three instances share one GPU that fits two; a client needs models
B and C concurrently while A sits idle. A naive per-request greedy plan evicted B
(still needed) to load C, then failed to reload B with `target_not_ready`. Four
layers — each a separate seam — fix it; `proxy/contention.test.ts` drives the whole
scheduler + coordinator + swap-lock stack on this scenario.

1. **Demand-aware eviction (scheduler).** `ApiProxySchedulerPlanRequest.protectedTargetIds`
   = the coordinator's `wantedTargetIds()` (holders ∪ waiters), populated once in
   `buildApiProxyPlanRequest`. `planMemoryEvictions` sorts victims **unprotected-first**
   (leading key), so a model with an in-flight or queued request is never evicted while
   an unwanted idle peer exists; it falls back to a wanted peer only when every
   candidate is wanted (graceful, no deadlock under saturation).
2. **Exclusive swap per domain (executor).** `domain-swap-coordinator.ts` serializes
   swaps on a compute domain: `executeApiProxyTargetReadiness` takes the per-domain
   lock and **re-previews fresh state under it** before mutating, so two executors
   never overlap a load/unload (no transient over-subscription, no stale plan) and the
   re-preview re-reads the wanted-set (a swap won't evict a target that just became
   in-flight). Resident-model requests (no readiness actions) skip the lock and stay
   parallel — the fast path adds no latency.
3. **Queue, don't 503 (executor).** A plan blocked at execution time is almost always
   transient (a peer mid-preemption, a sibling swap holding the lock): the executor
   waits and re-previews (`public-executor.ts:waitForPlanUnblock`, decoupled from the
   pass counter, abortable via the client signal) and returns `plan_blocked` only on a
   genuine timeout or client abort — so "evict A, then reload B in its place" happens
   transparently instead of erroring.
4. **Affinity batching + engine concurrency cap (coordinator).** `scheduleAdmission` admits
   resident (affine — target already a holder on an overlapping domain) waiters ahead
   of swap-needing waiters at equal priority, draining a model's queue before paying a
   swap; a fairness window (`swapFairnessMs`, default 2 s) lifts the preference once a
   swap waiter on an overlapping domain has starved. At that point the proxy checks which
   residents the scheduler could evict once running requests finish. It groups busy slots
   by instance across target aliases and defers lower-ranked refills on those instances.
   This check only orders requests. Eviction still needs a fresh executable plan with
   the actual slot activity. A queued request for a displaced instance refreshes
   its residency before it can use the fast path again. After affinity, tool continuations of
   running agent sessions go before fresh requests until a fresh waiter on an overlapping
   domain passes `continuationFairnessMs` (default 10 s; `docs/API_PROXY_PREEMPTION.md`). `decide()` caps concurrent same-target holders at the
   descriptor-selected concurrency argument (`--parallel`/`-np`, the smaller of vLLM
   `--max-num-seqs` and `--max-num-active-seqs`, or SGLang `--max-running-requests`), so excess queues in
   the proxy (priority-ordered, observable) instead of blindly inside the engine.

**Observability.** Each request trace carries `displacedTargetIds` — the targets it
unloaded/stopped to fit (idle eviction or busy preemption) — beside `schedulerActions`
and `queueMs`, surfaced in the Stats traces tooltip, so a failed battle is diagnosable
(which request displaced which model, and whether it queued). Captured from the
admission plan, so it reflects the *planned* displacement.

The fairness window governs dispatch order. It sets no deadline on a running
generation and cannot override priority, pins or eviction policy. Unlike an
ordinary request, a blocked Fusion branch can signal lower-priority preemptible
holders across the affected instance's aliases. A request delegated by another
node counts with its own priority and router model, even when the local target of
that instance ranks lower. For a router model unload, only holders of that model
are signaled. The swap waits for holders to yield or finish.
A suspended stream rejoins the memory queue and needs a fresh fit before regaining
its lease. If its own draw now exceeds the budget, the proxy reports HTTP 503
with `arriero_proxy_plan_blocked`, just as it would on initial admission.

## How it was built (and what the seams are)

Every phase below has landed; the sequence is recorded because the seams it
created are the ones a change has to respect.

- **Core schemas + pure ledger.** `MemoryPool`, `InstanceMemoryDraw`,
  `buildResourceLedger`/`checkDrawAdmission` in `@arriero/core`, the `resources`
  domain and the `config/resources.json` scaffold/refresh. `instance.memory` is
  threaded through the repository with poolId reference validation.
- **Manual-start admission.** `POST /api/instances/:id/start` takes `{ force }`
  and runs the ledger; over-budget returns a confirmable `409` carrying the
  `ResourceAdmission` shortfall, and the UI offers Start-anyway/Cancel. Proxy
  autostart bypasses this gate — it is planned by the scheduler instead. A
  capacity `warning` surfaces in the preflight endpoints (form preview). Bulk
  start is still ungated.
- **Scheduler memory axis.** The scheduler snapshot carries per-target `draws`
  and per-pool `{budgetBytes, usedByOthersBytes}`
  (`resources/ledger.ts:computeSchedulerPoolInputs`,
  `proxy/resource-domains.ts`), where `usedByOthers` is exactly the residents the
  proxy does not manage. A target whose process runs but is not ready carries
  `holdsMemory`: the scheduler counts its draw without offering it for eviction.
  `planMemoryEvictions` does quantitative fit plus greedy
  idle eviction, inert until draws are declared.
- **Coordinator redesign + compute QoS.** `requestComputeDomains` derives the
  per-request lease keys; `ComputeDomainCoordinator`
  (`proxy/domain-coordinator.ts`) is a multi-holder, multi-domain,
  individually-preemptible gate whose admission policy is an injected `decide()`
  (admit | preempt[leaseIds] | wait). The scheduler proposes busy-resident
  eviction (`preemptTargetIds`, gated by `allowBusyEviction`) and
  `buildDomainAdmissionDecider` (`proxy/domain-admission.ts`) is the
  scheduler-backed `decide`: a compute-QoS hold behind a strictly
  higher-priority running holder, then a live holder overlay (running ⇒ busy,
  suspended ⇒ freed) plus a pure re-plan to decide fit and which busy holders to
  preempt. The live path — `protocol-endpoint`, `fusion`, idle maintenance, the
  runtime snapshot — runs through the coordinator. A request with neither a
  compute domain nor a configured instance limit skips the coordinator.
- **Dropped along the way:** the target `resourceGroupId` and the legacy
  `ResourceGroupCoordinator`. Zod strips the field from stored configs on read.

## Future axes

NUMA / dual-socket: **manual pinning has landed** — an instance can bind to one
NUMA node, enforced via a cgroup v2 cpuset sibling slice (`docs/NUMA_PINNING.md`).
Topology and GPU→node affinity are exposed through `SystemResources`. Still
deferred: VRAM pools are unaffected; the `host` pool splits into per-node pools,
each becoming its own compute domain **automatically** — a domain is just the
poolId a draw touches, so no coordinator rework is needed. Per-node host budgets
are only meaningful with pinning (now present), but admission still treats `host`
as one pool, so over-subscribing a node's RAM is on the operator until the split
lands. Auto-deriving a binding from a GPU's PCIe-local node is also a later phase.
