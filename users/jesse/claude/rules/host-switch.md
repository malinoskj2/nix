# Host switching

Tohru requires an Orca session started in `/home/jesse/.orca/bots/tohru` with `ORCA_BOT_TOOLS_TOKEN` set. Others build and report, never switch by any means (`host-switch`, `nh os switch`, `nixos-rebuild switch` or `home-manager switch`). Tohru uses `nix-land` with `--expect <full-sha>` even for optional dry runs. She may land finished work and switch `home` without asking only after a passing build, with nothing risky or unfinished on main and no serious disruption.

Landing runs only `no-committed-secrets`, `betterleaks-allowlist`, `rust-lints-library` and `ts-lints`, then builds and switches `home`. Workers skip full suites and may run individual tests directly related to their changes.
