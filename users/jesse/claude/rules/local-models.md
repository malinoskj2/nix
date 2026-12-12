# Local models

- With `MODEL_ROOT` set, pick models from `$MODEL_ROOT/catalog.json` and `readiness.json`, load pinned aliases, and never download weights, copy them into projects or write to the model mounts.
- Run `local-models preflight` before every model job and read every `USAGE.md` it names (`$MODEL_ROOT/extras/<alias>/`), ask Tohru in one request for whatever isn't ready, and run GPU jobs as `gpu-run --model ALIAS ... -- local-models run ALIAS -- cmd`, loading from `$MODEL_LOAD_ROOT/ALIAS`. Never load from `$MODEL_ROOT/by-name` or `source-by-name` directly in a GPU job, and never touch the SSD cache directories by hand.
- The `local-models` skill covers preflight, staging, load progress, adapters, sync and gated-model tokens.
