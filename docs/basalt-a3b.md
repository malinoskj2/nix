# Basalt A3B uncensored profile

The `home` profile provides the `local-basalt` OpenCode provider at
`http://127.0.0.1:8742/v1`. The regular Qwen provider remains available.
The service generates a random API key at `$XDG_RUNTIME_DIR/basalt-a3b/key`
with mode 0600 inside a mode 0700 directory. OpenCode reads the key through
its file substitution. The service never logs the key, and the old `local`
key is rejected. CORS accepts only the local UI origins. Authentication
remains necessary because CORS alone does not prevent DNS rebinding.
Restart OpenCode after a complete service stop/start, which replaces the key.

| OpenCode model | Per-layer data |
| --- | --- |
| `local-basalt/qwen4-35b-a3b-uncensored` | RAM (`ple-io ram`) |
| `local-basalt/qwen4-35b-a3b-uncensored-nvme` | SSD (`ple-io direct`) |

Both aliases use the single catalog entry `qwen4-35b-a3b-uncensored`.
`local-models run` leases its selected storage view through `MODEL_LOAD_ROOT`.
The NVMe alias selects direct I/O. Before loading, both aliases require the
resolved pack path to be inside a configured shared SSD cache.
If staging falls back to canonical media, the request fails before loading.
The service derives `BASALT_A3B_SSD_ROOTS` from the host's shared cache tiers.

## Pack and engine

The catalog pins
`Shockem/Qwen4-35B-A3B-Uncensored-NVFP4-Basalt` at
`de23d1766018592300672d53290b119fc8f467ca`.
The file is `Qwen4-35B-A3B-Uncensored-NVFP4.basalt`,
46,795,561,695 bytes, with SHA-256
`ce2369c08994d2dcd061969daea6cbb1cd082a0a94c84307a7e136dadc616229`.
No conversion or adapter is applied.

The A3B service builds Basalt 0.7.1 for Blackwell `sm_120` and `qwen4exp`.
Its source hash is pinned separately from the regular Qwen engine.
The launcher supplies FFmpeg's shared libraries for Basalt's video decoder.
The [upstream 0.7.1 release](https://github.com/jesdga95/basalt/releases/tag/v0.7.1)
retains version 2 packs and configuration files.

Both modes configure DFlash 2, int8 KV, 262,144 context tokens, dynamic
vision, and a 2 GiB resident RAM budget. OpenCode advertises text, image,
and video inputs, reasoning, tools, and up to 32,768 output tokens.
These declarations describe the intended interface. Runtime validation of
multimodal inputs is separate from text and file-tool checks.
The backend enables `image-remote-only` with no file or URL allowlist.
Media must use inline data URLs. Local paths, `file://` URLs, and arbitrary
HTTP media URLs are refused even when the proxy forwards a loopback request.

## Process and lease lifetime

The `basalt-a3b.service` user unit runs a loopback-only llama-swap listener.
An unloaded listener has no GPU reservation and no loaded Basalt process.
The first inference request starts this process chain:

```text
llama-swap → profile loader → gpu-run → local-models run → watchdog → Basalt
```

The reservation covers model loading, requests, and engine teardown.
The proxy's 900-second idle timeout terminates the backend process tree.
The GPU scheduler reaps descendants before releasing the GPU lease.
The model storage lease ends with its loader process.
Basalt's own lazy loading and idle unload are disabled because unloading
only inside Basalt would leave its outer reservation alive.

The aliases belong to one mutually exclusive proxy group. Alternating
aliases unloads and reloads the engine, even though the pack is shared.
Warm filesystem caches can reduce I/O. They do not remove engine reloads.

An existing listener on port 8742 makes startup fail. The service retries
at most three times in 120 seconds. It does not choose another port.
Loopback binding does not authenticate the listener. A different local
process can occupy the port and receive client requests. Check service
health and the listening process before sending requests after startup errors.

## Agent sandboxes

Sandboxes reach the same listener through `basalt-a3b-bridge.socket`, a
user socket at `$XDG_RUNTIME_DIR/basalt-a3b-bridge/http.sock`. The sandbox
launcher mounts only that directory, read-only, at `/run/basalt-a3b-bridge`,
and the container's entrypoint forwards its own `127.0.0.1:8742` to the
socket, so the provider's `baseURL` is the same on the host and in a sandbox.
The key file isn't mounted: OpenCode in a sandbox finds no key, and the bridge
discards any credentials a client sends and adds the host key itself.

The bridge forwards `POST /v1/chat/completions`, `POST /v1/completions` and
`GET /v1/models` to `127.0.0.1:8742` and nothing else, so sandboxes can't
unload models, read logs or reach llama-swap's upstream and UI routes. It also
refuses a request whose `Host` isn't `127.0.0.1:8742` or `localhost:8742` or
that carries an `Origin`, which keeps a web page in the sandbox's browser from
using it, and bodies over 128 MiB. A sandbox request starts the engine through
the same `gpu-run` path as a host request.
A sandbox started before the socket keeps working once it starts, since the
launcher creates the directory.

`checks.x86_64-linux.basalt-a3b` runs the same provider through the real
llama-swap twice, on the host path with the key and on the sandbox path without
it through `socat` and the bridge, and checks the refused routes and headers. The launcher test checks the read-only mount.

## Linux memory policy

| Setting | Linux value |
| --- | --- |
| Scheduler reservation | 26 GiB |
| Engine reserve | 6144 MiB |
| Minimum desktop headroom | 4096 MiB |
| Watchdog lease ceiling | 27 GiB |

The Windows reference used a 1024 MiB reserve and reported about 29 GB
of VRAM use. Those values are reference measurements, not Linux defaults.
The Linux settings above are conservative configuration choices until
real inference measurements are available.

The engine reserve influences allocation planning. It is not a hard limit.
The watchdog waits two seconds between completed samples of attributed
lease memory and free VRAM. It stops the engine if attribution is
unavailable, lease memory exceeds 27 GiB, or free VRAM falls below 4096 MiB.
The lease may be absent during the first 120 seconds of engine startup.
After that grace period, a missing lease stops the engine. Once the lease
has appeared, its disappearance stops the engine without another grace period.
Telemetry timeouts and process scheduling add detection latency. Termination
has a two-second grace period before SIGKILL. An overshoot can last through
those delays, so this check does not enforce an instantaneous memory ceiling.
If the requested context cannot fit, the request fails. The profile does
not silently reduce context or change KV precision.

## Verification artifacts

`checks.x86_64-linux.basalt-a3b` exercises configuration, real proxy lazy
startup, conflicting listeners, alias switches, idle unload, reload,
manual unload, and watchdog process termination with fixture engines.
These checks load no model and require no GPU reservation.
`checks.x86_64-linux.basalt-a3b-ffmpeg` runs the upstream CPU-only decoder
library check and requires video support to be available.
`checks.x86_64-linux.basalt-a3b-media` exercises the upstream remote-only
policy with sockets and mock engines, including refusal of file URLs.

`basalt-a3b.verify` provides `basalt-a3b-verify OUTPUT_DIRECTORY`. It checks
the deployed service with both aliases and actual OpenCode file-tool
requests, alternates modes, performs manual unload and reload, and waits
for the full 900-second idle unload before another reload.
Each OpenCode run uses a dedicated agent and isolated client state, without
`--auto`. It names a fresh marker by absolute path. Permissions deny every
action except reading that marker; both its absolute and location-relative
internal path are allowed because OpenCode normalizes internal read resources.
Shell, bash, edits, writes, searches, external directories, and other tools
remain denied. The proof requires the first and only tool call to read the
exact absolute marker successfully and return its unpredictable contents.
Any wrong path, failed read, retry, or other tool request fails verification,
even when OpenCode denied its execution. Raw client logs stay local.
It records request timings, OpenCode events, and GPU scheduler samples.
It must run outside a GPU reservation: the service requests its own lease
for each backend lifetime. The tool removes an old `PASS` before preflight.
Sampler failures cancel requests and subprocesses. A new `PASS` appears
only after requests, final unload, and the telemetry sampler have settled
successfully. Cleanup and preflight failures leave no success marker.
The service must be unused by other clients during this check.

The canonical host catalog and verified pack must be deployed before the
runtime check can proceed. Host publication and activation are separate
from package builds and fixture tests.

The initial live run at `b93a07bb` exercised inference, aliases, memory, and
cleanup, but its OpenCode tool proof was incomplete because a relative read
failed before broader searches. It must be rerun with the restricted client.
Real image and video inference checks are N/A for that run; CPU policy tests
do not establish real media support. The RAM mode also logged an incomplete
PLE table lock (`mlock` failed). That latency concern remains documented for
follow-up; this verifier correction changes no model, memory, or unit settings.
