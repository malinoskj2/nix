# Unreal Engine in the agent sandbox

The sandbox includes Linux runtime libraries, Vulkan diagnostics, the foreign ELF
loader, `UnrealEditor`, `RunUAT`, and `unreal-sandbox`. It uses Epic's native MCP
from UE 5.8+, with `ModelContextProtocol` and `AllToolsets` enabled per project.
The engine itself is supplied separately: Epic's Linux download requires an Epic
account and is not fetched or redistributed by this flake.

## Install and start

Apply the Nix configuration through the usual host workflow.
Download the UE 5.8+ Linux ZIP from [Epic's Linux page](https://www.unrealengine.com/linux)
and save it in `~/.local/share/unreal-engine/downloads/`. Install it once on the host:

```sh
agent-sandbox-install-unreal ~/.local/share/unreal-engine/downloads/<filename>.zip
```

Every sandbox then mounts that host installation at the same path. The engine
is already available when a sandbox starts; startup does not extract it again.
The editor still runs inside the sandbox and must be launched to serve MCP.
Existing running containers keep their previous image and mounts until restarted.
Inside a new sandbox:

```sh
unreal-sandbox init ~/projects/MyGame/MyGame.uproject
UnrealEditor ~/projects/MyGame/MyGame.uproject
```

Use `unreal-sandbox prepare /absolute/path/Game.uproject` for an existing project.
Both `prepare` and the editor wrapper update the project's plugin entries and
per-user MCP preferences, preserving other settings. `init` creates a minimal
content-only project; C++ projects should use an appropriate engine template.
Inspect the `.uproject` change before committing it.

The engine is extracted into `~/.local/share/unreal-engine/<archive-name>` and
selected by the `current` symlink. The host shares that directory with every
sandbox. Installation requires space for both the downloaded ZIP and extracted
engine; it refuses to replace an existing installation directory. It extracts into
a staging directory and renames it once the engine is complete, so a failed install
leaves nothing behind. Alternatively, set `UE_ROOT` inside the sandbox to an
extracted Linux build in `~/projects` or another shared path.
Source checkouts must already have a compiled editor and the required plugins.

The wrapper uses the sandbox display through Xwayland and the NVIDIA Vulkan ICD.
When `DISPLAY` is unset it picks the Xwayland that belongs to the sandbox's sway.
It keeps Derived Data Cache and temporary files in `~/.cache/unreal-engine` rather
than the 4G `/tmp` tmpfs. Cache persists in the sandbox home. Build scripts and
bundled compiler/.NET binaries use the sandbox's `nix-ld` loader and runtime
libraries. `RunUAT` forwards arguments to the engine's automation tool:

```sh
RunUAT BuildCookRun -project=/absolute/path/Game.uproject \
  -platform=Linux -build -cook -stage -pak -package
```

## Fab plugin

Epic distributes the Fab plugin for Linux as a separate ZIP per engine version,
such as `Linux_Fab_5.9.0_0.0.23.zip`, from the Fab plugin page; downloading it
needs the owner's Epic account, so this flake neither fetches nor redistributes
it. The ZIP holds only `Engine/Plugins/Fab`, prebuilt for one engine build.
Install it into the shared engine once, on the host or in any sandbox:

```sh
agent-sandbox-install-fab ~/Downloads/Linux_Fab_5.9.0_0.0.23.zip
```

`agent-sandbox-install-fab` is `unreal-sandbox install-fab`. It installs into the
engine `UE_ROOT` names, else `~/.local/share/unreal-engine/current`. Before it
writes anything it reads the ZIP and refuses one that holds anything outside
`Engine/Plugins/Fab` or a symbolic link, whose `Fab.uplugin` names another engine
major and minor version, or whose Linux `UnrealEditor.modules` has another
`BuildId` than the engine's: Unreal would stop an unattended editor at a rebuild
prompt for that plugin. It then extracts into a staging directory beside the
engine and moves `Fab` into `Engine/Plugins` in one rename, so a refused or
failed install leaves the engine as it was and Unreal starts without Fab. The
ZIP is only read. Fab is enabled by default, so projects need no change, and every
sandbox sees it through the shared engine mount on its next editor start.

To upgrade, download the newer ZIP for the same engine and pass `--replace`; the
old plugin moves to `~/.local/share/unreal-engine/fab-previous/`, from which it
can be moved back or deleted. A new engine version is a new engine directory,
so install its own Fab ZIP after installing the engine. `unreal-sandbox doctor`
prints the installed Fab version, or fails if the installed plugin doesn't match
the engine; removing `Engine/Plugins/Fab` always returns the engine to stock.

Sign in from the editor's Fab window with the owner's Epic account; agents never
handle those credentials. The installer writes only the plugin's files, and
the editor keeps per-user state in the sandbox home (`~/.config/Epic`, with
temporary files under `~/.cache/unreal-engine`) and per-project state in the
project's `Saved/`, so nothing from a sign-in reaches the shared engine or the
Nix store. Each sandbox home signs in on its own, and the weekly home wipe,
which keeps only the paths listed in `agent-sandbox-clean`, signs it out again.

## Agents and verification

Codex configures `unreal-mcp` at `http://127.0.0.1:8000/mcp`. Claude Code's
sandbox plugin reaches the same URL through `agent-sandbox-mcp-lazy-http`, a
stdio bridge that starts without error when no editor runs, lists no tools
until the server answers, then announces them with `list_changed`. Codex's persistent config refreshes the managed
entry on container startup, preserving other servers and agent settings. Home
Manager also configures the connection for each host harness; host loopback
refers to a host editor, not an editor inside Docker. No Unreal port is
published from Docker.

Codex keeps this connection disabled by default, both on the host and in the
sandbox, so ordinary sessions do not try to contact an absent editor. After
starting the editor, enable it for an Unreal session with the `unreal` profile,
`~/.codex/unreal.config.toml`, which Home Manager installs on the host and the
sandbox writes on startup:

```sh
codex -p unreal
```

Start the editor before the agent, or reconnect the agent's MCP after startup.
Editor restarts require reconnecting existing direct HTTP sessions. One editor
per sandbox is supported; the wrapper holds a lock for its lifetime.

```sh
unreal-sandbox doctor
unreal-sandbox mcp-check
```

`doctor` validates the selected engine, GPU, Vulkan, compositor and MCP. `mcp-check`
performs a real HTTP initialization, lists tools, and calls `list_toolsets`.
Agents use `list_toolsets`, `describe_toolset` and `call_tool` for on-demand
discovery. Issue calls serially, as required by Unreal's game-thread execution.
A visible configuration entry or successful protocol fixture test is insufficient
evidence that the real editor works.

Epic recommends 32G RAM. The sandbox slice shares an 88G limit across all
containers. Run one editor/heavy build at a time; full source-engine compilation
requires a separately sized environment. Keep reusable engine/cache files and
report their disk footprint. Store captures in the current repository root's
globally Git-ignored `.tmp/` directory and provide their absolute host paths.

## Validation status

The runtime tools, project/config preservation and HTTP MCP client are testable
without Epic credentials. The flake's `unreal-sandbox-engine` check exercises those
with a stand-in engine and a local MCP protocol fixture. Actual editor rendering, shader compilation,
C++ compilation, packaging and native toolsets still require an Epic Linux
engine build and must be verified with the commands above.

References: [Linux quickstart](https://dev.epicgames.com/documentation/unreal-engine/linux-development-quickstart-for-unreal-engine),
[native Unreal MCP](https://dev.epicgames.com/documentation/unreal-engine/unreal-mcp-in-unreal-editor),
[Epic's MCP setup reference](https://github.com/EpicGames/unreal-engine-skills-for-claude-code-plugin/blob/main/skills/unreal-mcp/references/setup.md).
