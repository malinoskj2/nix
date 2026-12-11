---
name: gpu
description: Reserve the shared GPU for model loading, inference, GPU rendering, CUDA work, NVENC encoding, GPU-heavy tests or games, and decode video on NVDEC with gpu-decode. Use before any of these, to size a gpu-run budget, to queue a long job, or to explain why a job is waiting.
---

# GPU coordination

## Which launcher

- `gpu-run --vram <budget> --name "<job>" -- cmd` for workloads with a known peak. The budget is a conservative estimate of the whole peak: weights, inference/KV caches, activations, temporary working memory and a margin for the chosen context, batch size or resolution, not just the weights. Shared reservations run together when their budgets fit.
- `gpu-run --exclusive --name "<job>" -- cmd` for video generation or uncertain requirements.
- Add `--model ALIAS` (repeatable) for each local model the command loads through `local-models run`, so the host copies it to an SSD while the request is queued.
- `gpu-game --name "<game>" -- cmd` for games. A game is granted at once, whatever else holds the GPU, and never stops running jobs; while it runs, other requests wait as behind an exclusive lease, except the game stream's own `gpu-encode` lease, which runs beside it. In the agent sandbox, start the game stream with every game (the `game-stream` skill).
- `gpu-decode -- cmd` for NVDEC decoding (below). NVENC encoding (`*_nvenc`), CUDA filters (`*_cuda`, `*_npp`), other CUDA compute, rendering and models need `gpu-run`. `gpu-encode` takes only the game stream's encoder settings and runs `game-stream encode`, nothing else, so it can't hold other NVENC work.
- Ordinary browsers and compositors need no reservation. Inside a lease (`GPU_LEASE_ID` set), run commands directly; never nest a reservation.

## Holding and waiting

- Keep the reserved command running under `gpu-run` through GPU cleanup; don't detach it. A persistent model server stays inside its reservation until stopped or fully unloaded; pausing a process doesn't release VRAM.
- As an Orca worker, queue work that may wait or run long with `gpu-run --background` (same options, plus `--wake-on-grant` to hear when it starts). It returns at once, Orca treats the idle turn as a deliberate wait, and a message with the exit status and the log's tail wakes you when it finishes. End your turn; don't poll or sleep.
- Elsewhere run `gpu-run` itself as a background command (Claude's `run_in_background`).
- `gpu-status` (or `--json`) shows who holds the GPU and why a job waits.

## Decoding video

- Decode on NVDEC by default for frame extraction, analysis, thumbnails and montages: `gpu-decode -- ffmpeg -hwaccel cuda -threads 2 -i in.mp4 ...`, or a `*_cuvid` decoder with `-resize WxH` to scale on the decoder. Add `-hwaccel_output_format cuda` only when frames stay on the GPU. Other scaling and filters run on the CPU.
- In Python, run the script under `gpu-decode` and open videos with PyAV's `av.open(path, hwaccel=av.codec.hwaccel.HWAccel(device_type="cuda"))`, which the sandbox's `python3` has, or another NVDEC reader.
- `gpu-decode` registers a 1.5 GiB lease per decoder, for one decoder or `--sessions 2`, and runs directly inside an existing lease. Run at most one per agent.
- It exits 75 when the GPU stays unavailable for `--timeout` seconds (default 120), when the scheduler can't attribute VRAM to it, or when its decoders exceed the budget (8K or long-GOP 4K streams can). Then decode on the CPU.
- The budget is enforced by detection, not a hard ceiling: VRAM is sampled every 2 seconds, and an over-budget decoder gets SIGTERM, then SIGKILL 10 seconds later.
- Disposable `sandbox-runner` siblings have no telemetry socket, so `gpu-decode` there always exits 75.
- CPU fallback: `nice -n 19 ffmpeg -threads 2 ...`, at most two at once per agent, with Python decoders likewise limited to two threads.

## Never

Bypass the scheduler because utilization looks low, change `GPU_SCHEDULER_DIR`, delete lease files, reduce desktop headroom, or stop someone else's workload to get a slot. If the scheduler or the shared sandbox mount is unavailable, report it and stop GPU work.
