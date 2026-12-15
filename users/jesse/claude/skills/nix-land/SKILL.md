---
name: nix-land
description: Tohru only. Merge finished nix-config work to main in /home/jesse/nix and switch home with nix-land or host-switch, then check the desktop came back. Use when landing a nix branch or a sandboxed worker's commit.
---

# Landing nix work

Only Tohru (session started by Orca in `/home/jesse/.orca/bots/tohru` with `ORCA_BOT_TOOLS_TOKEN` set) runs any of this. Others commit, build and report.

- Jesse has opted out of agent reviews for the `nix` repository unless he explicitly requests one. Run the automated checks.
- `nix-land <branch> --expect <sha>` pins the full branch commit and merges it into `main` in a temporary clone. A live landing requires local `main` to equal `origin/main`. A pure listing validates the output structure by name. Each package, shell, app and formatter of the local system is evaluated individually. Each non-host check is built individually, then only `home` is built. Dry runs select the same targets. Every step uses `--max-jobs 1 --cores 4`. The first failure stops the landing, with one retry per landing for known orca-ade test flakes under load. Changed Rust goes through rust-lints.
- With the current switch service, the service builds the pinned home toplevel before the push, holds its GC root, and activates the same output after local and GitHub `main` both match. Dry runs and `--no-switch` build the home check directly. When deploying this protocol for the first time, run the candidate package with `nix run 'git+file:///absolute/path/to/worktree?rev=FULL_SHA#nix-land' -- --from-worktree /absolute/path/to/worktree --expect FULL_SHA`. The installed service also evaluates the pinned home toplevel after the first push. Standalone `host-switch` builds and activates published `main`.
- A live landing pushes through the Betterleaks gate, switches home and restarts idle bots' sandboxes. It ends with `LANDED <sha>` or `FAILED <stage> <reason>`. Send follow-ups only after `LANDED`.
- `FAILED memory` means available memory stayed below a step's floor for `NIX_LAND_MEMORY_WAIT` seconds (1800 by default) or could not be read. The floor is 16 GiB for MemAvailable, agent.slice and agent-nix.slice, and 8 GiB for nix-daemon.service. For capped cgroups the check uses the lower of memory.high and memory.max, less usage plus reclaimable inactive cache. Wait for memory to return. If the first deployment already pushed, finish with standalone `host-switch` once memory returns. Use one target per command.
- For a sandboxed worker's detached commit, use `nix-land --from-worktree <path> --expect <sha>` with the same full SHA for the dry run and the landing.
- Report the commit you switched and its result, and name any other agents' commits on `main` Jesse hasn't seen.
- After the switch, check that Orca, its agents, the sandboxes and the running services came back as they were, and report anything that didn't.
