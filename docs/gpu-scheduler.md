# GPU reservations

The optional Home Manager setting `services.gpu-watch.enable = true` installs a
read-only check every fifteen minutes. It is disabled by default.
`gpu-watch --dry-run` prints its decisions without saving state or sending an Orca message;
`gpu-watch --capture` prints bounded diagnostic observations. Run the monitor on
the host so it can see workloads across sandbox process namespaces.

The watch logs queueing, storage progress and process activity separately.
Storage reaching memory and CPU or output activity do not establish inference
progress. An hour of unchanged observable work, or no visible workload for a
running lease, requests inspection through Tohru (the sole Manager is the
fallback). Games are exempt from inactivity checks. Missing observations alert
after thirty minutes. Each lease and the observation monitor have a six-hour notification
cooldown; failed delivery retries without setting that cooldown. Timer gaps over
twenty-five minutes reset the evidence window. The watch never kills workloads,
releases reservations or edits scheduler files.

Check `journalctl --user -u gpu-watch.service` for decisions and delivery errors.
Protected processes whose `/proc` files deny access are skipped; a running
lease with no visible workload still requests inspection. Crashes and the
90-second service timeout trigger `gpu-watch-failure.service`, which uses
separate state and bounded commands to notify Tohru, falling back to an urgent
desktop notification if Orca is unavailable. Failure notifications have their
own six-hour cooldown and record delivery in
`~/.local/state/gpu-watch-failure/failure-alert.json`.
State is stored in `~/.local/state/gpu-watch/state.json`; records disappear from
the observation history when their leases disappear. Keep the previous monitor
active until a host dry run and the deployed timer have been verified.

`gpu-run` coordinates the home desktop's GPU 0 across the host and all agent
sandboxes. It allows concurrent workloads with declared peak VRAM budgets,
and exclusive workloads for video generation and demanding games. It is
cooperative admission control: programs that bypass the launcher can still use
the GPU, and a reservation does not impose a driver memory limit.

```sh
gpu-run --vram 4GiB --name "small model" -- python small-model.py
gpu-run --exclusive --name "video generation" -- python generate-video.py
gpu-game --name "game" -- game-command
gpu-status
gpu-status --json
```

Use a conservative peak estimate, including weights, inference/KV caches,
activations, temporary allocations and a safety margin for the chosen context,
batch size or resolution. The scheduler does not estimate these for you. Known
peaks can use shared reservations even for larger models; unknown workloads and
video generation should use `--exclusive`. An oversized
shared request fails rather than waiting forever. `--timeout 60` limits time in
the queue; otherwise a request waits until admitted or interrupted. Commands
inside an existing reservation run directly; nested reservations are rejected.

## Waiting in the background

An Orca worker whose request queues behind other reservations shouldn't hold a
foreground tool call open, and a worker that just ends its turn is reported to
its coordinator as stopped. `gpu-run --background` covers both:

```sh
gpu-run --background --vram 12GiB --name "upscale pass" -- python upscale.py
gpu-run --background --wake-on-grant --exclusive --name "video" -- python generate.py
```

It finds the worker's Dispatch from Orca (`--orca-dispatch` overrides it),
starts a detached coordinator and returns once the request is queued, printing
the lease, the log path (`--log` sets it) and the PID that cancels it. The
coordinator runs an ordinary foreground `gpu-run` as its child, so admission,
supervision, timeouts and the nesting rule are unchanged. While that child is
queued or running, the coordinator holds an
`orca orchestration check --peek --wait` on the worker's mailbox, filtered to a
type workers never receive: Orca counts a held waiter as a deliberate rest, and
the filter leaves every other message to normal delivery. When the child exits
it releases the waiter and sends a `status` message to the worker's own
`dispatch:` mailbox with the exit status, duration and the log's tail, which
wakes Claude and Codex workers alike. `--wake-on-grant` also sends one when the
reservation starts. Outside an Orca worker `--background` refuses; run
`gpu-run` as the harness's own background command instead.

For a demanding Steam game, set its Properties → General → Launch Options to:

```text
gpu-game --name "Gears E-Day" -- %command%
```

The launcher is installed in Steam's environment. Put it before any existing
launch wrapper so the lease exists before Proton or the game allocates VRAM.
Games without this launch option hold no lease. GameMode remains
responsible for CPU policy; its hooks cannot gate GPU allocations before launch.

## Queue and memory policy

- A game never waits. `gpu-game` skips admission entirely: desktop headroom,
  memory outside leases (OpenCode's local models among it), other shared or
  exclusive leases and the queue are all ignored, so a second game starts too.
  It still records an exclusive lease, so `gpu-status`, telemetry and
  `gpu-watch` see it and the game runs supervised with `GPU_LEASE_ID` set.
  Nothing already running is stopped or touched, decoders included.
- While a game's lease is held, every other request waits as it would behind
  an exclusive workload, so models don't load into a game's VRAM. Counting the
  game as a shared lease would need a VRAM budget nobody can state for a game,
  and any guess either lets a model squeeze the game or blocks for no reason.
- Running work finishes normally. Requests are FIFO. An exclusive request at
  the head blocks later shared requests, so a stream of small jobs cannot
  starve it.
- Shared admission counts each active job at the greater of its declared peak
  budget and attributed GPU usage. Unused budget remains reserved for inference,
  even while the model is idle or has not loaded yet. Memory outside active
  leases is counted separately, with a minimum 4096 MiB desktop allowance.
  For example, on a 32 GiB GPU, a model using 20 GiB with a 24 GiB peak budget
  can share with a 2 GiB job: 24 + 2 + 4 = 30 GiB. Loading more weights or
  inference buffers does not consume another reservation for the same job.
- A socket-activated host user service queries NVIDIA compute-process memory and
  reads each same-user process's `GPU_LEASE_ID` from host `/proc`. Workers from
  all sandbox PID namespaces can therefore be attributed without exposing host
  `/proc` inside containers. Only memory tagged with a currently running lease
  gets credit. Unknown processes, retired leases, missing metrics and unreadable
  process environments remain outside the leases. The socket accepts no commands
  or client-supplied paths and is accessible only to the user.
- If the host attribution service is unavailable or its response is invalid,
  admission falls back to adding all active peak budgets to measured GPU usage
  (or desktop headroom, whichever is larger). This deliberately double-counts
  loaded models until attribution is restored. If aggregate telemetry also
  fails, admission waits. Existing older clients keep their conservative policy.
- 4096 MiB is reserved for desktop use. Exclusive admission requires no active
  leases and measured usage at or below that allowance. The desktop, browser,
  OBS and display servers continue to run; exclusive means exclusive among
  participating workloads. It does not guarantee the entire physical VRAM.
- NVIDIA telemetry is checked under the admission lock before each grant.
  `gpu-status` reports memory, attributed allocations, running reservations,
  waiting jobs and the reason each job is blocked. Telemetry is a snapshot,
  not hardware isolation: jobs must honor their peak budgets.

Keep the command running until GPU cleanup is complete. Persistent model servers
must run inside their reservation for their whole resident lifetime. For a
per-request integration, unload the model before allowing the reserved command
to exit. Suspending a process does not free VRAM. Unloading is the workload's
responsibility.

## OpenCode's local models

OpenCode's local model servers are an owner-approved exception to all of the
above: the plain `opencode` local providers, `qwen-opencode`, `qwen-prompt` and
the `local-basalt` provider ([Basalt A3B](basalt-a3b.md)) never call `gpu-run`.
A load starts at once, whatever other leases hold the GPU, exclusive ones and
games included, and nothing in the scheduler stops it. They still load through
`local-models run`, and each server runs under a supervisor (`qwen-supervise`,
or Basalt A3B's own loader) built on `gpu-run`'s: it becomes the subreaper of
the server's tree, forwards stop signals, kills whatever is left after the
grace period and exits only once every descendant is gone. The supervisor sets
an empty `GPU_LEASE_ID`, so a server started inside someone else's reservation
isn't credited to it.

The scheduler has no way to register external VRAM, and none is needed: the
host attribution service already counts memory of processes without a running
lease as use outside leases. Shared admission charges it against the card,
and exclusive admission waits until it is gone, so other jobs see the VRAM as
taken while an OpenCode model is loaded. `gpu-watch` only inspects lease
records, so it never flags or asks anyone to stop these servers. Nothing
protects a reservation from them either: a job admitted beside a loaded
OpenCode model, or one an OpenCode model loads beside, can run out of VRAM.

## Local models

A job that loads a catalog model names it with `--model ALIAS` (repeatable, or
comma-separated) and loads it through `local-models run` inside the
reservation:

```sh
gpu-run --exclusive --model hy-pano-2.0 --name "panorama" -- \
  local-models run hy-pano-2.0 -- python generate.py
```

Before queueing, `gpu-run` runs `local-models stage ALIAS...`, which asks the
host's stage service to copy the model from media to the scratch SSD. The copy
runs while the request waits, so a job that queued long enough loads from the
SSD, and one granted sooner waits for the copy already under way rather than
reading the same bytes from media alongside it. The queued request doesn't
count a load and holds the model's copies from eviction for 6 hours; the
`local-models run` the job starts counts its own load. A refused or failed
request only costs the SSD copy. See
[SSD staging](local-models.md#ssd-staging-and-load-progress).

## Interactive Qwen in OpenCode

`qwen-opencode [--llama | --bonsai | --uncensored [--moe]] [--idle-minutes N] [opencode args...]`
opens the OpenCode TUI (`opencode --standalone`) with a pinned model from the
shared model catalog. The launcher checks readiness before it starts. Sync
missing files through the host's [local model service](local-models.md).
Arguments after the launcher's leading options go to OpenCode unchanged.

OpenCode talks to [llama-swap](https://github.com/mostlygeek/llama-swap) on a
loopback port that stays fixed for the session, behind a key of the session's
own. The model loads on the first request. For Qwen 4, llama-swap starts
`qwen-supervise --kill-after 20 -- basalt-server ...`, with no GPU reservation
(see [OpenCode's local models](#opencodes-local-models)). It holds requests until
the server is healthy. A streaming request that waits gets llama-swap's loading
messages in the reasoning stream, so OpenCode's header timeout never fires.
Listing models doesn't load anything. After `--idle-minutes` (default 5, or
`QWEN_OPENCODE_IDLE_MINUTES`, rounded up to whole seconds) without a request,
llama-swap stops the supervisor, which stops the model server and frees the
VRAM; OpenCode stays open and the next request loads the model again. Quitting
OpenCode, a signal or a crash of either process stops the model server:
llama-swap, the supervisor and OpenCode are started with a parent-death signal.
A server still running 20 seconds after it was asked to stop is killed, with
every process it started, before its supervisor exits; llama-swap waits 40
seconds before killing the supervisor itself. On exit the launcher unloads
every model and waits for its supervisor to finish before stopping llama-swap,
whose own shutdown would first spend its 30 seconds on open requests. Nothing but the opening line,
which names the session's log, reaches OpenCode's terminal: llama-swap's own
log, its access log and the servers' output go to that log under
`~/.local/state/qwen-prompt/`, such as
`qwen-opencode-regular-moe-<date>-<time>-<random>.log`, which moves to a single
`.1` backup at 8 MiB. Each launcher keeps its 10 newest session logs, plus any
older one a running session still holds.

Qwen 4 uses Basalt with an FP16 KV cache and a 256k context. On the host,
`qwen-prompt` prepares the pack from the pinned FP8 checkpoint on first use.
`qwen-opencode` and the plain OpenCode picker use it once prepared. The
GGUF fallback uses llama.cpp, Q4_0 KV and MTP. Pass `--llama` to either
dedicated launcher to select it explicitly. Long-prompt tests peaked at
25,756 MiB on Basalt and 26,256 MiB on llama.cpp.

`qwen-opencode --uncensored` serves Qwen3.8 27B Uncensored with its 256k text
profile, a 4k output limit and a Q4_0 cache. In one run with a 261,120-token
prompt, GPU usage peaked 23.9 GiB above baseline. The one-shot
`qwen-prompt --model uncensored` uses a 16k context and an f16 cache.

`qwen-opencode --bonsai` opens OpenCode with `local-qwen/ternary-bonsai-2.5-27b`.
It uses the text-only Q2_0 GGUF with full GPU offload, one slot, Flash
Attention, its native 256k context and a 16k output limit. Its attention cache
has the same dimensions as dense Qwen. The Q8_0 cache uses 8.5 GiB. In one RTX
5090 run with a 261,120-token prompt, GPU usage peaked 18.6 GiB above the
baseline. The model loads on the first request and unloads when idle.

`qwen-opencode --uncensored --moe` and `qwen-prompt --model uncensored --moe`
select SC117’s Qwen3.8-Flash-Next Uncensored GSQ-RCO IQ3_XXS, a 512-expert
mixture-of-experts model served through [Strata](https://github.com/Niko1221/Strata).
It has a native 256k context and keeps an int8 KV cache in VRAM. At 256k the
12 attention layers' keys and values hold 3 GiB of raw int8 data before
quantization scales and other runtime buffers.

The 42.9 GB (about 40 GiB) of routed experts don't fit the card, so it runs
Strata's resident low-RAM mode (`--resident-experts`): the GPU caches a fixed
number of the most-used experts and page-locked system RAM holds the rest. The
28.8 GB n-gram table stays on disk and is read a few rows per token. Every GiB
of experts taken off the card goes into RAM, so `qwen-opencode --uncensored --moe` offers
four VRAM profiles as models in OpenCode's model list:

| Model | Context | Peak VRAM | Pinned RAM | Prompt tok/s | Generation tok/s |
| --- | --- | --- | --- | --- | --- |
| `flash-next-20g` (default) | 256k | 22.0 GiB | 32 + 4 GiB | 5,740 | 80 |
| `flash-next-16g` | 256k | 16.0 GiB | 36 + 1 GiB | 4,180 | 40 |
| `flash-next-12g` | 128k | 11.6 GiB | 36 + 1 GiB | 3,040 | 45 |
| `flash-next-8g` | 64k | 8.0 GiB | 34 + 1 GiB | 980 | 26 |

Pinned RAM is the expert budget plus the parked-conversation cache. Peaks and
speeds were measured on the regular model with an 8.6k-token prompt and 512
tokens out; time to the first token was 1.5, 2.1, 2.9 and 8.9 s. The 16G run
used a 4 GiB conversation cache, which doesn't change VRAM or speed. The KV
cache for the whole context is allocated at load, so a longer prompt shouldn't
raise the peak, but full-context prompts and the uncensored model haven't been
measured. Flash-Next runs next to other GPU work, but the lower profiles take most of
the sandboxes' 64 GiB of RAM. An expert budget short of what the GPU doesn't
hold reads the rest from the SSD and swaps the host, so the budgets aren't
trimmed further. `qwen-prompt --model uncensored --moe` uses the default profile at 16k.

Each profile is a llama-swap model with its own Strata settings, and llama-swap
runs one at a time. Picking another profile in OpenCode unloads Strata and
starts it again with the new profile; requests for the new profile queue behind
the reload, which takes about 20-30 seconds. The `qwen` model, which OpenCode uses as its small model for titles, is a
llama-swap `warm` selector: it takes whichever profile is loaded or loading
(the default when none is) and has the smallest context, so it never triggers
a reload. Only one Flash-Next runs at a time
across all sandboxes, since two would not fit in RAM: each `--moe` server
holds `~/.cache/qwen-prompt/strata/serve.lock`, and another one waits for it
before starting, which is up to `--idle-minutes` after the other one
was last used. The idle unload frees both the VRAM and the pinned RAM.

The first `--moe` launch for a model builds Strata's pack in
`~/.cache/qwen-prompt/strata/<shard>/`, before starting the server: the tensor
index, the tokenizer and a 43 GB `experts.bin` the resident mode copies from.
A build runs once at a time and only publishes a complete pack.

In Orca's agent picker, OpenCode on `home` runs plain `opencode` in the
repository's sandbox, with the host's Venice models; run `qwen-opencode` there
yourself for local Qwen, since the scheduler directory and `$MODEL_ROOT` are
mounted. Orca's OpenCode status plugin posts to Orca's loopback port with
`fetch`, which the container can't reach, so sandboxed OpenCode panes show no
working or done status.

## Shared leases and lifecycle

The host and sandboxes bind the same `/run/user/<uid>/gpu-scheduler` directory.
A short `flock` on `admission.lock` serializes updates. Each queued or running
request holds a separate locked JSON record. The launcher supervises its command
and adopts detached descendants, keeping the reservation until all of them exit.
The lease descriptor is also inherited by the command. Ordinary interrupts are
forwarded to the command's process group; its exit status is preserved.

After a process exits or is killed, records with no surviving lock holders are
reaped by the next scheduler command. No daemon restart can forget active leases.
Never remove the directory, admission lock, or lease files while workloads are
running: replacing an inode splits the coordination domain. This is a local
filesystem protocol for one user and one GPU, not a distributed lock service.
Programs must not escape supervision into unrelated existing services. A force
kill of a supervisor whose workers close inherited descriptors can lose the
reservation; measured memory remains a secondary check, not hardware isolation.

The sandbox launcher creates and binds the host directory into new containers.
A sandbox missing that mount fails closed rather than creating a private queue.
`GPU_SCHEDULER_DIR` exists for isolated tests; all production workloads use the
default shared directory.

## Agent configuration and rollout

Claude's global GPU rule and Codex's global `AGENTS.md` include the same policy:
reserve before GPU work, estimate peak VRAM, use exclusive mode when uncertain,
wait rather than bypass, and unload before releasing. The sandbox's system
Claude instructions include it too.

Build and apply the `home` configuration through the normal NixOS workflow, then
restart sandboxes to pick up the package and shared mount, restart agent sessions
to load the instructions, and set launch options on demanding Steam games.
Building alone does not activate these changes.
The `gpu-scheduler-telemetry.socket` user unit must be active for attribution;
an updated host and newly started sandboxes use it through the shared scheduler
directory. `systemctl --user status gpu-scheduler-telemetry.socket` checks it.

## Verification

```sh
nix build '.#gpu-scheduler' '.#checks.x86_64-linux.gpu-scheduler' '.#checks.x86_64-linux.qwen-prompt'
nix build '.#nixosConfigurations.home.config.system.build.toplevel'
```

Tests use a fake NVIDIA memory probe and real processes and file locks. They
cover concurrent grants, exclusive barriers, games skipping admission, cancellation,
telemetry failure, descendant lifetime and command exit status without loading
models or allocating GPU memory. `qwen-opencode`'s tests run the real llama-swap
with fixture commands to cover idle unload, reloading, profile switches, and
cleanup on exit and signals; a fake `gpu-run` fails any test that calls it. Two
tests hold an exclusive lease with the packaged gpu-run and temporary telemetry,
start a model server beside it without waiting, and check that the packaged
`qwen-supervise` reaps a server that ignores SIGTERM while the lease stays
untouched. They exercise both idle unload and shutdown with an open request. The one-shot test runs
the pinned OpenCode at 256k against a canned loopback API.
