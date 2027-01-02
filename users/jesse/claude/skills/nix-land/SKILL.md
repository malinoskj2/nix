---
name: nix-land
description: Tohru only. Merge finished nix-config work to main in /home/jesse/nix and switch home with nix-land or host-switch, then check the desktop came back. Use when landing a nix branch or a sandboxed worker's commit.
---

# Landing nix work

Only Tohru (session started by Orca in `/home/jesse/.orca/bots/tohru` with `ORCA_BOT_TOOLS_TOKEN` set) runs any of this. Others commit, build and report.

- Jesse has opted out of agent reviews for the `nix` repository unless he explicitly requests one. Run the automated checks.
- `nix-land <branch> --expect <sha>` pins the full commit and merges it into `main` in a temporary clone. Live landings require local `main` to equal `origin/main`. Use `--dry-run` only for a separate preview, still pinning `--expect <sha>`.
- The pure evaluation validates the lock, structure, packages, dev shells, apps and formatter. One batch builds only `no-committed-secrets`, `betterleaks-allowlist`, `rust-lints-library` and `ts-lints`. The linters are build-only. Then `home` builds separately. Workers may run individual relevant tests on demand, such as `nix build '.#nix-land.tests.landing'`. Skip full suites and `nix flake check` for landing.
- Keep the out-links under `~/.local/state/nix-land`. They protect the last check batch and direct home build from GC. Each home generation retains its direct flake inputs. Builds use up to four jobs for checks and one for home, scaling cores to memory and ~90% CPU. On cgroup OOM the step retries once with `--max-jobs 1 --cores 4`.
- With the current switch service, `nix-land` sends the service `home`'s derivation from its own clone. The service copies the commit into its host-only repository with every object's hash checked, evaluates it there, refuses any other derivation or a `checks.<system>.host-home` that differs, builds the pinned toplevel before the push (also with dynamic core scaling and OOM fallback, and with real Nix instead of `iets`), holds its GC root, and activates the same output after local and GitHub `main` both match. Dry runs and `--no-switch` build `checks.<system>.host-home` directly. When deploying a new `nix-land` version whose `host-switch` protocol hasn't changed, you can run the candidate package directly with `nix run 'git+file:///absolute/path/to/worktree?rev=FULL_SHA#nix-land' -- --from-worktree /absolute/path/to/worktree --expect FULL_SHA`. If it says the installed service is older, use the installed `nix-land`. `host-switch --main` builds and activates published `main` with the same checks. Without an option it changes nothing. `docs/host-switch.md` covers its refusals and rolling back.
- A live landing pushes through the Betterleaks gate, switches home and restarts idle bots' sandboxes. It ends with `LANDED <sha>` or `FAILED <stage> <reason>`. Send follow-ups only after `LANDED`.
- `FAILED interrupted` means a signal stopped it. The reason says whether `main` was already pushed.
- If `nix-land`, `repo-land` or `host-switch` itself is at fault, run `nix-land-bash`, `repo-land-bash` or `host-switch-bash` with the same options and report the fault. Never use one to get past a refusal.
- `FAILED memory` means available memory stayed below a step's floor for `NIX_LAND_MEMORY_WAIT` seconds (1800 by default) or could not be read. The floor is 16 GiB for MemAvailable, agent.slice and agent-nix.slice, and 8 GiB for nix-daemon.service. For capped cgroups the check uses the lower of memory.high and memory.max, less usage plus reclaimable inactive cache. Wait for memory to return. If a landing already pushed before switching, finish with `host-switch --main` once memory returns.
- For a sandboxed worker's detached commit, use `nix-land --from-worktree <path> --expect <sha>` with the full commit SHA.
- Report the commit you switched and its result, and name any other agents' commits on `main` Jesse hasn't seen.
- After the switch, check that Orca, its agents, the sandboxes and the running services came back as they were, and report anything that didn't.
- After `LANDED`, give the original coordinator both full SHAs. When Tohru owns the original Run and the item is finished, follow `orca-worktrees` and run `item-close NUMBER --landed DISPATCH nix-land EXPECT_SHA LANDED_SHA` there. Never delegate removal to the worker or run it from a different chat.
