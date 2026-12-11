# GPU

- Reserve through the shared scheduler before models, GPU rendering, GPU-heavy tests or games: `gpu-run --vram <peak> --name "<job>" -- cmd` (or `--exclusive` when the peak is unknown), `gpu-game` for games, `gpu-decode` for NVDEC decoding. NVENC needs `gpu-run`; only `game-stream` uses `gpu-encode`, the encode lease admitted beside a game. Browsers and compositors need none; inside a lease (`GPU_LEASE_ID` set) don't nest one.
- Keep the reserved command running under its reservation through unloading and GPU cleanup; never detach a server or model process from its lease, since paused or orphaned processes still hold VRAM.
- As an Orca worker, queue with `gpu-run --background --wake-on-grant` and end your turn; elsewhere run `gpu-run` as a background command.
- Never bypass the scheduler, touch its leases or stop someone else's job. If it is unavailable, report it and stop GPU work.
- Exception, by the owner's decision: OpenCode's own local model servers (`opencode`'s local providers, `qwen-opencode`, `qwen-prompt` and the `local-basalt` provider) start at once without a reservation, even while another lease, including an exclusive one, holds the GPU. Don't wrap them in `gpu-run`; their VRAM counts as use outside every lease.
- The `gpu` skill has budgets, decode limits and CPU fallbacks.
