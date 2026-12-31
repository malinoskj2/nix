---
name: sbox
description: Work with s&box game projects, the s&box editor, game and dedicated server, and sbox-cli, the engine's MCP bridge. Use when the folder contains a .sbproj file, the user mentions s&box, or a task needs the s&box SDK, its editor or sbox-cli.
---

s&box ships its agent instructions with the engine. From the project folder, run `sbox-cli --skill`
and follow what it prints; `sbox-cli --skill <name>` prints one skill or reference. Read the notes
below first: they replace its "Find sbox-cli" section and override anything it says about
launching the engine.

## In the agent sandbox

Run s&box only in an agent sandbox, never on the host.

- The SDK is a shared build mounted read-only at `/opt/sbox` (`FACEPUNCH_ENGINE` is
  `/opt/sbox/game`; the C# references are in `/opt/sbox/game/bin/managed`, and the engine's source
  is beside it). `SBOX_ROOT` points the tools at another built checkout. A sandbox started before
  the SDK was configured lacks the mount; say so rather than copying the SDK.
- `sbox-cli`, `sbox-dev` (editor), `sbox` (game) and `sbox-server` (dedicated server) are on
  `PATH`. Never run the executables under `/opt/sbox/game` directly, and never copy the SDK. The
  wrappers give each editor, game or server process its own writable overlay on the game
  directory, thrown away when it exits; set `SBOX_OVERLAY=<dir>` to keep one (its `upper/`
  holds the logs) or reuse it across runs.
- Compiled shaders, Vulkan pipeline caches and C# assemblies persist in `~/.cache/sbox`, which
  the wrappers mount over the engine's cache folders in every overlay, shared by all sandboxes and
  worktrees; the NVIDIA driver's cache is `~/.cache/nvidia`. Both are automatic. s&box
  checks entries against their sources, so an edited shader, include or SDK build recompiles
  only what changed. Finished shaders are stored by project path, about 170 MB for each copy of a
  project. Starting an editor, game or server on a project marks that copy's finished shaders as
  used, then trims the cache to a month and 100 GiB, oldest first, at most every 15 minutes, so a
  copy nobody starts ages out. To rule the cache out, run with `SBOX_CACHE=off`, or clear it with
  `rm -rf ~/.cache/sbox` while nothing runs.
- The editor and game need the display: run `sandbox-display up` first (the
  `sandbox-wayland-display` skill), and start them with `swaymsg exec --` or in the background.
  They render on the GPU: check `nvidia-smi` and the shared memory headroom before starting one,
  and run one editor per sandbox.
- Start an editor offline with MCP on:
  `sbox-dev -nosteam -offline -mcp -project /abs/path/game.sbproj`, then attach with
  `sbox-cli --connect` or `sbox-cli --call ...` from the project folder. `sbox-cli --project` and
  `--game` also work: the wrapper runs the editor or game they own inside an overlay.
- The editor offers to install s&box's own agent skill: choose **Don't ask again**. This skill is
  managed by the Nix config and already points at `sbox-cli --skill`.
- The Linux editor has no Hammer, ModelDoc or AnimGraph yet ("Native tools aren't supported on
  non-Windows builds"); edit maps and animation graphs some other way, or say what's blocked.
- `sbox-server` hosts a local dedicated server for multiplayer tests. Keep it on the sandbox's
  own network; don't expose it beyond the preview ports.
- An editor or game that needs Steam ownership or sign-in can't get it here without the owner:
  ask rather than working around it.
- Stream to the owner when you judge a live look useful. Follow the `game-stream` skill for what to
  send with the URL and for cleanup.
