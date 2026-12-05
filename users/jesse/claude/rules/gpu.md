# GPU

- Reserve through the shared scheduler before models, GPU rendering, GPU-heavy tests or games: `gpu-run --vram <peak> --name "<job>" -- cmd` (or `--exclusive` when the peak is unknown), `gpu-game` for games, `gpu-decode` for NVDEC decoding. Browsers and compositors need none; inside a lease (`GPU_LEASE_ID` set) don't nest one.
- As an Orca worker, queue with `gpu-run --background --wake-on-grant` and end your turn; elsewhere run `gpu-run` as a background command.
- Never bypass the scheduler, touch its leases or stop someone else's job. If it is unavailable, report it and stop GPU work.
- The `gpu` skill has budgets, decode limits and CPU fallbacks.
