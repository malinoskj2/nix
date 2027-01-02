---
name: sandbox-games
description: Use before sandbox game development, Steam, Unreal, s&box, game assets or game tool setup. Covers shared installations, login, launch, rendering and engine selection.
---

# Game tools

Follow repository-specific procedures first. Check for a local guide under `tools/` before recording. Read each applicable skill before using a tool.

| Tool | Use it for | Skill |
| --- | --- | --- |
| s&box SDK: `sbox-cli`, `sbox-dev` (editor), `sbox` (game), `sbox-server` | s&box projects (`.sbproj`): the shared read-only SDK at `/opt/sbox`, the editor on the sandbox display driven through `sbox-cli`'s MCP bridge, local multiplayer tests against `sbox-server` | `sbox` |
| Sandbox display | Any editor, game or window | `sandbox-wayland-display` |
| Blender | Modeling, rigging, rendering and asset conversion (Cycles with CUDA and OptiX) | none |
| Sculta, Hullyeah, BoneDry, Jolteon, RootCause | Modeling and CAD, mesh cleanup, LODs and collision, rigging and animation, lighting and rendering, terrain and flora | one per engine |
| goal-planner | Work that spans more than one of those engines, in one `achieve` call | `goal-planner` |
| Gemini Neon (`agy`) | Default for concept art, textures, sprites, reference images and edits | `neon-image` |
| Codex | The same images once agy refuses with `RESOURCE_EXHAUSTED` | Native `imagegen` in Codex, `codex-image` elsewhere |
| fal | Paid image-to-3D, text-to-3D, rigging and image models, only when the request explicitly asks for fal | `fal` |
| game-stream | Showing the owner a game running in the sandbox, with input, when you judge a live look useful | `game-stream` |
| game-latency | Input latency and presentation of a game on the host's Hyprland | `game-latency` |
| media-gallery | Presenting three or more renders, screenshots or clips, or anything the owner must choose between | `media-gallery` |
| local-models | Locally stored model weights for generation or analysis | `local-models` |

Sandboxes keep shader caches automatically: s&box's compiled shaders, pipeline caches and C# assemblies in `~/.cache/sbox`, and the NVIDIA driver's in `~/.cache/nvidia`, both shared by every sandbox and kept across the weekly wipe. Entries are keyed by content, so an edited shader or include recompiles and nothing else does. Clear one only to rule it out: `rm -rf ~/.cache/sbox` or `~/.cache/nvidia` with no editor or game running.

## Steam

Full sandboxes on `home` run in Steam mode: Docker's seccomp filter and its `/proc` masking are off, so bubblewrap and anything built on it, such as Steam, Proton's pressure-vessel and `buildFHSEnv` programs, run here (`cat /proc/self/status | grep Seccomp` shows `0`). Start the Steam client with `swaymsg exec -- sandbox-steam`, which brings the display up and points Steam at sway's Xwayland, and set the game’s Steam launch options to `sandbox-steam-game %command%` before launching it with `swaymsg exec -- sandbox-steam -applaunch <appid>`. `sandbox-steam-game` starts the game without Steam's overlay in `LD_PRELOAD`, which fails to load in the sandbox. `sandbox-steam` starts Steam in offline mode whenever a saved login allows it, so the game doesn't take the account's one game session from the human playing on the host; it says which mode it used, and a client that is already running keeps its mode until `sandbox-steam -shutdown`. Use `sandbox-steam --online` only when a game can't run offline, and tell the human first, since an online launch ends a game they're playing on the host. The human signs in to Steam themselves: if it opens at the sign-in screen or account picker, stop and ask them to sign in with "Remember me" checked through **Open game stream** on your tab in Orca, on the computer the sandbox runs on since the page is plain HTTP (or a VNC client at `$AGENT_SANDBOX_VNC_URL`), then wait until they confirm. That client stays online, so before launching a game, quit it with `sandbox-steam -shutdown` and start it again with `swaymsg exec -- sandbox-steam`, which then starts offline. Never type or ask for their Steam credentials. The Steam client, its saved login and compatibility prefixes live in the shared sandbox home, so every sandbox uses the same login; Steam clients in two sandboxes at once would share that state without seeing each other, so check with the human before starting one while another agent is running a game. The few worktrees with a private home have their own client, login and prefixes. The launcher copies host app manifests into the home’s `~/.local/share/Steam`, whose `steamapps/common` and `steamapps/workshop` mounts are the host's own game library and Workshop content, read-write. A mod you install, swap or remove there changes the game the human plays on the host, so keep the original of every file you replace, put it back when the task doesn't need the change kept, and report what you changed. The copied manifests are set to update only on launch, so the client does not update shared games in the background. The launcher seeds empty tool directories from installed host Proton and runtime tools, and the sandbox copy of Proton Hotfix gets the E-Day NVIDIA and NVAPI settings. Don't verify or update a shared game from the sandbox, and don't launch one that needs an update: the sandbox client's manifests are private copies, so the host's Steam would no longer match the files. Ask the human to update it in host Steam instead, and to install any other Proton or runtime there, since one the sandbox client installs lands in the host's library.

## Unreal Engine

Use Epic's UE 5.8+ Linux installed build. The runtime and helpers are installed;
the proprietary engine ZIP must be downloaded through the human's Epic account.
Install it once on the host with
`agent-sandbox-install-unreal ~/.local/share/unreal-engine/downloads/<filename>.zip`.
Every sandbox mounts that installation, so it is available immediately on startup.
`unreal-sandbox install /path/to/Linux.zip` also works inside a sandbox.
The default root is `~/.local/share/unreal-engine/current`; set `UE_ROOT` inside
the sandbox to use another extracted build in a shared directory.

- New content project: `unreal-sandbox init ~/projects/MyGame/MyGame.uproject`
- Existing project: `unreal-sandbox prepare /absolute/path/Game.uproject`
- Editor: `UnrealEditor /absolute/path/Game.uproject` (keep it running in a terminal)
- Live check: `unreal-sandbox doctor`, or `unreal-sandbox mcp-check` for only MCP
- Build/cook/package: `RunUAT BuildCookRun -project=/absolute/path/Game.uproject -platform=Linux -build -cook -stage -pak -package`

Epic's Fab plugin is optional: the owner downloads the Linux Fab ZIP matching the engine
(`Linux_Fab_5.9.0_<version>.zip` for 5.9) and installs it into the shared engine once with
`agent-sandbox-install-fab <zip>` (`unreal-sandbox install-fab`, `--replace` to upgrade), which
refuses an archive whose engine version or build differs. `unreal-sandbox doctor` reports it. Fab
signs in with the owner's Epic account inside the editor; never type or ask for those credentials.

Preparation enables `ModelContextProtocol` and `AllToolsets` and persists auto-start
preferences. The editor wrapper selects Vulkan and the sandbox's Xwayland display,
starts MCP on `http://127.0.0.1:8000/mcp`, and keeps shader cache and temporary build
files under `~/.cache/unreal-engine`. The bundled SDK/toolchain is used for C++;
GCC is not a replacement for Unreal's Linux toolchain.

Claude Code, Codex, Antigravity (`agy`), OpenCode and Grok have an `unreal-mcp` connection configured.
Codex, `agy` and OpenCode disable it by default. Claude's is a quiet stdio bridge that lists no
tools until the editor's server answers, then picks them up without a reconnect. For Unreal work, start the editor, then launch
`codex -p unreal` to enable it for that session, run
`agy mcp enable unreal-mcp` before starting `agy`, or enable it in OpenCode's `/mcps`.
Start the editor before starting the agent, or reconnect MCP after editor startup
or restart. A configured connection alone does not prove the engine is available:
require `mcp-check` or a successful read-only `list_toolsets` call. Discover toolsets
with `list_toolsets`, inspect them with `describe_toolset`, then use `call_tool`.
Issue Unreal tool calls serially; the editor executes them on the game thread.
Run one editor per sandbox. MCP stays on container loopback and is not published
to the host. Host harnesses use their own loopback and need a local editor.

Epic recommends 32G for one editor, over a third of the 88G limit all sandboxes share.
Avoid simultaneous editors and heavy builds; a full source-engine build needs a separately sized
environment. Preserve the installed engine and reusable shader cache when cleaning
up a task, and report their size. See `docs/unreal-sandbox.md` in the Nix repo.

## s&box

The shared s&box SDK is mounted read-only at `/opt/sbox`, and `sbox-cli`, `sbox-dev` (editor), `sbox` (game) and `sbox-server` on `PATH` run it, the last three each in a writable overlay of its own. Never run the SDK's executables directly or copy the SDK. The `sbox` skill covers launching the editor offline with MCP and driving it through `sbox-cli`. Their compiled shaders, Vulkan pipeline caches and C# assemblies persist in `~/.cache/sbox`, shared by every sandbox, and the NVIDIA driver's shader cache in `~/.cache/nvidia`.
