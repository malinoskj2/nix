# Games

Run games, game editors and game servers only in an agent sandbox, never on the host. Each tool's skill holds its rules; read it before use.

| Tool | Use it for | Skill |
| --- | --- | --- |
| s&box SDK: `sbox-cli`, `sbox-dev` (editor), `sbox` (game), `sbox-server` | s&box projects (`.sbproj`): the shared read-only SDK at `/opt/sbox`, the editor on the sandbox display driven through `sbox-cli`'s MCP bridge, local multiplayer tests against `sbox-server` | `sbox` |
| Sandbox display | Any editor, game or window | `sandbox-wayland-display` |
| Blender | Modeling, rigging, rendering and asset conversion (Cycles with CUDA and OptiX) | none |
| Sculta, Hullyeah, BoneDry, Jolteon, RootCause | Modeling and CAD, mesh cleanup, LODs and collision, rigging and animation, lighting and rendering, terrain and flora | one per engine |
| goal-planner | Work that spans more than one of those engines, in one `achieve` call | `goal-planner` |
| codex-image | Raster art: concept art, textures, sprites, reference images | `codex-image` |
| fal | Paid image-to-3D, text-to-3D, rigging and image models, only when the request explicitly asks for fal | `fal` |
| game-stream | Showing the owner a game running in the sandbox, with input; start it whenever you launch a game | `game-stream` |
| game-latency | Input latency and presentation of a game on the host's Hyprland | `game-latency` |
| media-gallery | Presenting three or more renders, screenshots or clips, or anything the owner must choose between | `media-gallery` |
| local-models | Locally stored model weights for generation or analysis | `local-models` |
| River Boy's `tools/recording` | Silent NVENC gameplay clips of the sandbox output, verified and exported to MP4 (its `README.md`) | none |

Sandboxes keep shader caches automatically: s&box's compiled shaders, pipeline caches and C# assemblies in `~/.cache/sbox`, and the NVIDIA driver's in `~/.cache/nvidia`, both shared by every sandbox and kept across the weekly wipe. Entries are keyed by content, so an edited shader or include recompiles and nothing else does. Clear one only to rule it out: `rm -rf ~/.cache/sbox` or `~/.cache/nvidia` with no editor or game running.

If game work is missing a key tool that would substantially help (an editor, plugin, MCP server, library, license or access), don't work around it or go without silently: ask Tohru to resolve it, saying what you need and why. Resolve her with the agent-team lookup (`agent_team_bot Tohru manager`) and send an Orca question.
