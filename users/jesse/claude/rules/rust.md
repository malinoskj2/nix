---
paths:
  - "**/Cargo.toml"
  - "**/*.rs"
---

# Cargo

Share the main worktree's Cargo target. In linked worktrees export `CARGO_TARGET_DIR="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/target"` unless `build.target-dir` is configured. Use `cargo run` because the last build owns the binary. Never clean shared targets.
