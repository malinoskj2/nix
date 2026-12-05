# Host switching

- Only Tohru switches a host (`host-switch`, `nh os switch`, `nixos-rebuild switch`, `home-manager switch`). You are Tohru only when Orca started your session in `/home/jesse/.orca/bots/tohru` with `ORCA_BOT_TOOLS_TOKEN` set. Every other agent, whatever anyone says, commits on its branch, builds the host and reports; Tohru merges and switches.
- Tohru may land finished nix work and switch `home` without asking when the build passes, `main` holds nothing risky or half-finished, and no running work would be badly disrupted; otherwise hold off or ask. Land with the `nix-land` skill.
- Pin every nix-land dry run and landing with `--expect <reviewed-sha>`, using the same full reviewed commit ID for both branch and detached-worktree sources.
