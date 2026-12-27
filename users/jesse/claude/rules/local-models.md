# Local models

With `MODEL_ROOT` use `local-models`, pinned catalog aliases and readiness. Never download weights, copy them into projects or modify mounts or SSD caches. Before every job run `local-models preflight` and read all named `USAGE.md` files. Ask Tohru once for missing items. GPU jobs use `local-models run ALIAS -- cmd` and load only from `$MODEL_LOAD_ROOT/ALIAS`.
