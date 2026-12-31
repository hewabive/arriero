# PolyStrata with Qwen4 on a GTX 1080 Ti

On 2026-12-31 the [qualification command](../OPENAI_SERVER.md#qualify-a-server) passed
with both the scripted HTTP server and local weights from Unsloth. The tested
[PolyStrata revision](https://github.com/simplexai-labs/PolyStrata/tree/27396a3a191454fe846e31178908fb5c61aeceeb)
was built from source for Pascal using the experimental CUDA 12 path. The host ran Linux
with CUDA 12.4, driver 580.196.11, a GTX 1080 Ti with 11 GiB VRAM and 30 GiB system RAM.

The resident profile used `qwen4-35b-a3b-ud-q3_k_xl` with both GGUF shards checked by
setup, an 8192-token context and a 1024 MiB VRAM reserve. Vision, MTP, lazy loading,
model switching and idle unload were disabled. The instance used `evictionPolicy: never`
and the definition limited the proxy to one active request.

## Results

The table gives wall-clock milliseconds from a single run of each profile. The mock
uses a 20 ms scripted delay. Startup ends at readiness. Restart begins after the first
process has exited and includes a successful chat response from the new process.

| Check | Scripted mock | Qwen4 |
| --- | ---: | ---: |
| Startup | 465 | 16165 |
| Chat | 292 | 1459 |
| Stream | 258 | 217 |
| Two simultaneous clients | 488 | 394 |
| Cancel and recover | 303 | 2393 |
| Separate reasoning and correct answer | 729 | 1230 |
| Weather tool call with Paris as the city | 1886 | 2446 |
| Restart and chat | 1287 | 43512 |

The real server logged a disconnect with `cancel=True` after three tokens. The next
request completed. Both server processes exited with code zero. At the end of the first
batch the process tree held 10.25 GiB anonymous RAM and 2.26 GiB file-backed RAM.
NVML and a separate driver reading agreed on 10122 MiB of process VRAM. After shutdown
the device returned to its initial 8 MiB used and no compute process remained.

A preliminary run reached readiness in 26.2 s and restarted with a response in 16.8 s.
That run set the upstream model directly on a temporary target. The table uses the
reloadable configuration with the served ID on the managed instance. Startup times
varied across runs. These measurements do not establish a latency guarantee.

Separately, a full Arriero server reloaded the route created through the admin API,
restarted and served a Russian-language question through the saved alias. The model
returned the correct city. This run covers single-slot operation only. Concurrent GPU
execution, memory pressure, automatic eviction and native model switching remain untested.
