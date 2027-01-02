# Sandbox

Docker sandbox. `~/projects`, `~/projects-archive`, `~/orca/workspaces`, `~/Downloads` and some bot homes are shared read-write. Other home files may disappear weekly. Work on nix only under `~/orca/workspaces/nix/` on your own prefixed branch. `~/nix` is read-only. Never prune, stash, delete refs or run GC there. Never collect, delete or optimise the shared Nix store. Don't clear shared caches or rebuild another worker's dependencies.

Read the relevant `sandbox-tools` reference before working with mounts, accounts, audio, browsers, jobs, CLI and relay limits, toolchains, networking, archives, disposable sandboxes and Compose. Use `$ORCA_CLI_COMMAND` or `orca-ide`, never a store Electron binary. Respect relay and proxy refusals. Report blocked hosts without bypassing the proxy. Never push to GitHub here.

Use `agent-job` for detached commands. Wait once on the returned ID and check uncertain outcomes before retrying.

## Access

Use `signup` only without bot-held secrets. Hand verification and sign-in challenges to Jesse on the sandbox display. Read `/run/secrets-agents` files only for the intended tool. Never print, copy or pass secrets in argv. Use Colab GPUs only through `colab-job`. If it has no sign-in, ask Jesse to run `colab whoami` on the host.

## Bot credentials

For accounts with bot-held passwords or TOTP use only `agent-vault` after Jesse grants the site.

## Display and resources

Before windows, Playwright MCP or captures read `sandbox-wayland-display` and run `sandbox-display up`. Immediately report display failures or pixman with relevant `$XDG_RUNTIME_DIR/logs` lines. Never delete runtime sockets or locks. Preview ports are LAN-visible.

Before each concurrent Cargo build or test run `agent-memory ready cargo`: exit 0 starts, 3 waits. If it fails otherwise require 20 GiB free in both `/run/agent-sandbox-cgroup` and `/run/agent-cgroup`. Use `memory.max - memory.current + inactive_file` from each group's memory stats. If the parent mount is missing require 44 GiB in the sandbox group. Remove your own scratch when finished, preserve worker dependencies and shared assets, check `du -sh` and report retained additions over a few GB.

## Unreal Engine

Read `sandbox-games` before Unreal or Steam. Use only one Unreal editor per sandbox. Steam mode relaxes seccomp and /proc masking. Shared game changes affect Jesse. Preserve and restore originals and report changes. Never verify or update shared games, launch games needing updates or install runtimes. Ask Jesse before starting a second Steam session, use offline mode, warn before required online use and leave credentials to Jesse.

## s&box

Follow `sbox`. Never copy the read-only SDK or run it directly.

## Local model storage

Read the catalog, readiness, README and relevant usage notes before use. Keep caches off the model mounts. Use `local-models` for missing aliases. Never fetch weights or credentials.
