---
name: nix-land
description: Tohru only. Merge finished nix-config work to main in /home/jesse/nix and switch home with nix-land or host-switch, then check the desktop came back. Use when landing a nix branch or a sandboxed worker's commit.
---

# Landing nix work

Only Tohru (session started by Orca in `/home/jesse/.orca/bots/tohru` with `ORCA_BOT_TOOLS_TOKEN` set) runs any of this. Others commit, build and report.

- `nix-land <branch> --expect <reviewed-sha>` refuses a moved branch and merges the reviewed commit into `main` in a temporary clone (local `main` must equal `origin/main`), checks it one target at a time instead of `nix flake check` (one pure evaluation of the pinned merge lists the outputs and checks their structure; then each package, shell, app and formatter of this system and each other system's host is evaluated, and each check built with hosts last, every one in its own Nix command with `--max-jobs 1 --cores 4` and only while the machine, agent.slice and agent-nix.slice have 16 GiB available and nix-daemon.service 8 GiB), stopping at the first failure and retrying one check once per landing when only VM-test timeouts or orca-ade load timeouts failed, runs rust-lints on changed Rust, pushes through the Betterleaks gate, runs `host-switch`, restarts idle bots' sandboxes, and ends with `LANDED <sha>` or `FAILED <stage> <reason>`. Send follow-ups only after `LANDED`.
- `FAILED memory` means MemAvailable (16 GiB) or the room under a capped cgroup a build runs in (its memory.high, else memory.max, minus usage plus reclaimable inactive cache: 8 GiB for nix-daemon.service, 16 GiB for agent-nix.slice and agent.slice) stayed short for `NIX_LAND_MEMORY_WAIT` seconds (1800 by default) before a step, or either couldn't be read; nothing was pushed. Wait for the memory to come back and run the same command again rather than lowering anything. Never run `nix flake check` or evaluate several hosts in one command yourself.
- For a sandboxed worker's detached commit: `nix-land --from-worktree <path> --expect <reviewed-sha>`, passing the same full reviewed SHA to the dry run and the landing.
- `host-switch` activates exactly the head of `main` on `home`, and only once that commit is also `main` on GitHub, so push a manual commit first.
- Report the commit you switched and its result, and name any other agents' commits on `main` Jesse hasn't seen.
- After the switch, check that Orca, its agents, the sandboxes and the running services came back as they were, and report anything that didn't.
