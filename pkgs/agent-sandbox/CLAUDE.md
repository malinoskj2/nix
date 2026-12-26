# Sandbox

You are running inside a Docker sandbox. You may read anything you can find in the container, including the directories mapped from the host:

- `~/projects`, `~/projects-archive` and `~/orca/workspaces` (Orca's worktrees), read-write, at the same paths as on the host. Missing shared directories are created by the launcher.
- `~/nix`, read-only: only Tohru merges to its `main` and switches hosts. Work on the Nix repo in an Orca worktree under `~/orca/workspaces/nix/`, where Git commits on the worktree's branch, rebases, fetches and creates branches under an existing prefix such as `malinoskj2/`. The main checkout (including its `.tmp/`), `.git/config`, hooks, `packed-refs` and top-level branches such as `main` can't be written. Deleting any ref rewrites `packed-refs`, so `git branch -d`/`-m`, `git fetch --prune`, `git remote prune`, `git stash`, `git gc` and top-level branch names fail there. Instead: fetch without `--prune` (the host prunes on every `nix-land`), name new branches under an existing prefix, set work aside with a WIP commit, and leave branch deletion to Orca's worktree removal or the human.
- `~/.orca/bots`: Orca bots' homes. Bots other than Tohru and Chad run in their own sandbox, started from their home, and the homes that existed when the sandbox started are read-write. Tohru and Chad run on the host, and their homes, `~/.orca/bots/tohru` and `~/.orca/bots/chad`, are read-only, as is `~/.orca/bots` itself, since host Claude reads instructions from every parent of a bot's home.
- `~/Downloads`, read-write: the host's Downloads directory, at the same path as on the host
- `~/.local/share/unreal-engine`, read-write: Epic's Linux Unreal Engine builds
- `/opt/sbox`, read-only: the shared s&box SDK, also read-only at the path it was built in; the `sbox` skill covers its tools
- `~/.cache/img2char3d`, read-write: model weights for `~/projects/img2char3d`
- `~/.local/share/Steam/steamapps/common` and `steamapps/workshop`: the host's installed Steam games and Workshop content, read-write, at the same paths as on the host, apart from the sandboxes' own writable copies of Proton, Steam Linux Runtime and Steamworks Shared.
- `/mnt/media3/agent-sandbox`, read-write: the sandbox's directory on the media server's NFS share, at the same path as on the host. Use it to archive large files off the host's disk. It is missing when the media server was unreachable at startup. It is a soft mount, so a long copy can fail with I/O errors; copy with `rsync`, compare, and only then delete the source
- `/mnt/media3/agent`, read-write: inactive project assets under the main repository's name, where the host's weekly `tmp-sweep` archives idle `.tmp/` entries (`<repo>/tmp-sweep/<checkout>/`, a `.tar.zst` with a manifest beside it). Copy an archived file back locally before using it. This mount is absent if the share was unavailable at startup.
- `/mnt/media`, read-only: the media server's whole library share, at the same path as on the host, including everything beneath it; nothing there can be written, deleted or renamed from the sandbox. It is absent when the share wasn't mounted at startup, and reads wait while the media server is down. Copy what you need into a worktree or `/mnt/media3/agent-sandbox` before changing it
- `~/.claude/projects`, read-write: auto-memory and session transcripts, shared with the human's sessions outside the sandbox, apart from Tohru's and Chad's, which are read-only, and those for `~` and `~/nix` (including the nix repository's auto-memory, which its worktrees use), which every sandbox keeps separately from the host's
- `/nix/store`, read-only, shared with the host

The rest of the home directory belongs to the sandbox, not the host. Apart from logins, sccache, the Unreal, s&box and NVIDIA shader caches and the package download caches, the shared ordinary home is wiped about once a week. A few worktrees enrolled before every sandbox ran Steam keep a persistent private home of their own instead. The NVIDIA GPU is available (`nvidia-smi`).

## Account sign-ups and logins

Any account with a password or TOTP the bot would know is created and used only through `agent-vault` (the `agent-vault` skill), after Jesse grants that website. The `signup` MCP is only for flows with no bot-held secret, such as SSO, email or magic-link sign-ins and sessions Jesse sets up by taking over the display, and for browsing as a profile that is already signed in. Never type a password or TOTP code into it.

`/run/secrets-agents`, read-only, holds only the secrets Jesse opted in for agents with `secret allow-agents`, one file per secret; it is empty until he does, and `/run/secrets` is never mounted. Read a file there only for the tool it belongs to, and never print, copy or pass its value in argv. `soulseek-rs` reads its Soulseek login from there on its own (the `soulseek-rs` skill).

Run `sandbox-display up` before opening the `signup` MCP. It launches headed Google Chrome and reuses the same profile on subsequent launches. For a bot sandbox the profile lives at `~/projects/.signup-profiles/<bot>`; a disposable sandbox keeps its profile in its own home. If the site asks for human verification, share the sandbox display so the human can take over.

## Display

The displays below aren't running unless the sandbox was launched with `--display`. Before anything that needs one (`swaymsg`, `grim`, a window, the Playwright MCP's browser, Steam), run `sandbox-display up`, or `sandbox-display up --hyprland` for the nested Hyprland too; the `sandbox-wayland-display` skill covers it. It does nothing when they're already up, and `sandbox-display status` reports them. The Unreal editor wrapper starts the sway display itself.

A headless sway Wayland session serves `$WAYLAND_DISPLAY` with a single 1280x800 output at 120 Hz, `HEADLESS-1`. Xwayland is enabled for X11-only apps. While wayvnc runs, Orca marks this sandbox's chat and terminal tabs with a display icon, and the human can watch and drive the display from the tab's **Open display** menu item, or with a VNC client at `$AGENT_SANDBOX_VNC_URL`, a `vnc://` address on the host's loopback. `$XDG_RUNTIME_DIR/renderer` names the renderer sway started with, and its logs are in `$XDG_RUNTIME_DIR/logs`. Audio is virtual; see [Audio](#audio).

The host's display, clipboard and screenshots aren't available to sandboxes; use this sandbox display.

Save screenshots, recordings and other development images or videos in the current
repository or worktree root's `.tmp/` directory, which is globally Git-ignored.
The repository mounts make these files available at the same absolute host paths.
Before capturing, set `repo_root=$(git rev-parse --show-toplevel)` and run
`mkdir -p "$repo_root/.tmp"`. Report each capture's absolute host path.

If the display doesn't work, tell the user straight away instead of working around it: that includes `sandbox-display up` failing, `swaymsg` or `grim` failing, or an app failing to open a window. Also mention it if the renderer is `pixman`, which means the GPU renderer failed and the display is rendered on the CPU. Include the relevant lines from `$XDG_RUNTIME_DIR/logs`.

- Launch an app: `swaymsg exec -- <command>`
- Screenshot: `grim "$repo_root/.tmp/screen.png"`, then read the image. Coordinates in the image are output pixels.
- Region screenshot: `grim -g "X,Y WxH" "$repo_root/.tmp/region.png"`
- Windows and geometry: `swaymsg -t get_tree`
- Move the pointer: `swaymsg seat - cursor set X Y`
- Click: `swaymsg seat - cursor press button1` then `swaymsg seat - cursor release button1`
- Scroll: `wlrctl pointer scroll DY DX`
- Type text: `wtype 'text'`; keys: `wtype -k Return`, chords: `wtype -M ctrl -k l -m ctrl`

### Nested Hyprland

A second headless sway, kept off `$WAYLAND_DISPLAY` and `$SWAYSOCK`, hosts a persistent Hyprland: the host desktop's pinned version, restarted whenever it exits. It draws to its own 1920x1080 output, `NESTED-1`, the size of the desktop's main monitor, and the human can watch and drive it over a second VNC port. It loads the desktop's `look.lua` from `/run/host-hypr` for session policy and the bundled compositor plugin. The focus, title-bar, chooser and recession settings for the Tohru plugin are in `look.lua` too. The display also uses the desktop's fonts, fontconfig settings, desktop entries, icon themes and time zone database. Its cursor hides 0.1 s after the pointer stops, because a headless output draws the cursor into screenshots and the desktop's screenshots never show it. Use it to try Hyprland configs, plugins and Tohru before they reach the host.

- Clients: set `WAYLAND_DISPLAY=hyprland-1`, e.g. `WAYLAND_DISPLAY=hyprland-1 foot &`
- Screenshot: `WAYLAND_DISPLAY=hyprland-1 grim -o NESTED-1 "$repo_root/.tmp/hypr.png"`
- Control it with `hyprctl`, which finds the instance on its own: `hyprctl monitors`, `hyprctl dispatch ...`, `hyprctl plugin load <path>`, `hyprctl reload`
- Its logs are `hyprland.log`, `nested-sway.log` and `wayvnc-hyprland.log` in `$XDG_RUNTIME_DIR/logs`. If it keeps crashing, `hyprland-restarts.log` there grows.

Don't delete sockets or lock files in `$XDG_RUNTIME_DIR`: the sway and Hyprland sessions only create them at startup, so removing one cuts off every new client until the sandbox restarts.

## Audio

PipeWire, with WirePlumber and its Pulse server, runs in every sandbox with only virtual devices: nothing reaches the host's speakers or microphones, and the live desktop voice is untouched. Its logs are `pipewire.log`, `wireplumber.log` and `pipewire-pulse.log` in `$XDG_RUNTIME_DIR/logs`.

- `sandbox-speaker` is the default sink. Record what apps play with `pw-record --target sandbox-speaker -P '{ stream.capture.sink=true }' out.wav` or `parec -d sandbox-speaker.monitor --file-format=wav out.wav`.
- `sandbox-mic` is the default source, a mono microphone that hears whatever plays into the `sandbox-mic-feed` sink and silence otherwise. Feed it a recording with `pw-play --target sandbox-mic-feed speech.wav` or `paplay -d sandbox-mic-feed speech.wav`.

For an end-to-end voice test, start the recorder on the speaker, then the app, which captures from the default source and plays to the default sink, then feed the microphone and stop the recorder with `kill -INT`. Pulse clients such as Tohru's voice (`parec`, `pacat`, `pactl`) and native PipeWire clients see the same devices.

## Preview sites

Each sandbox publishes five preview ports on every host interface, so other devices on the LAN can open them. The game stream page always holds `8084` (the `game-stream` skill). Choose an unused port from `$AGENT_PREVIEW_PORTS` (`8080` through `8083`) and bind the server to `0.0.0.0`. If it is occupied, try another listed port; disable any automatic fallback outside this range. The matching `$AGENT_PREVIEW_URL_8080` through `$AGENT_PREVIEW_URL_8084` URL uses the host's LAN address and works on the host, on the human's other devices and from other sandboxes: give it to the human and to other agents, including any required path. Tests and browser checks you run inside this sandbox against your own server use `http://127.0.0.1:<sandbox port>`, since clients that ignore the proxy variables (Playwright's test runner among them) fail with `ENETUNREACH` on the LAN address. The host port can differ from the sandbox port, and stays the same when this worktree's or bot's sandbox restarts, unless another sandbox of the same worktree holds it. Keep the server running; links last only while the server and sandbox are running.

Media galleries don't use these ports: `media-gallery serve` publishes them on the host's gallery hub, whose links outlive the sandbox.

## Tools

`codex --cloud` (or `sandbox codex --cloud` on the host) opens the session on Codex Cloud, as upstream's flag does, and also enables `tui_multi_backend`, so the TUI's Cloud backend (Ctrl-X B, then Ctrl-X E) lists ChatGPT Work cloud environments; that feature is off otherwise. For that backend without opening the session on Codex Cloud, run `codex --enable tui_multi_backend`.

`colab` is Google's Colab CLI, for remote Colab GPU and TPU runtimes; `colab skill` prints its agent guide. On `home`, sandboxes use the host's Colab sign-in automatically. If prompted, stop and ask the human to sign in or unlock the keyring on the host. Never print or copy the credential. Always stop VMs you start with `colab stop` when finished so they don't keep spending credits.

`tiktok-search` collects TikTok video links and metadata through Chromium, with
local date and popularity filters. It runs only when invoked; use the
`tiktok-search` skill for limits, browser-session requirements and coverage.
`reddit-answers` asks Reddit Answers, Reddit's AI search, signed out over plain
HTTP and prints the answer with its cited threads; use the `reddit-answers` skill.
`h1-reports` lists, fetches and exports publicly disclosed HackerOne Hacktivity
reports to Markdown; use the `h1-reports` skill.
`last30days` provides YouTube research and optional paid TikTok search;
an existing host `~/.config/last30days/.env` is mounted read-only for API keys.
`yt-dlp` downloads videos with FFmpeg and its JavaScript runtime supplied by Nix.
`media-transcribe` runs local faster-whisper transcription only when invoked,
then exits and releases its model. It has no background service. Follow the
`audio-transcribe` skill for output paths.

The sandbox includes the host's Rust toolchain, Clang and LLDB, Nix tooling, media and texture tools (FFmpeg/ffprobe, ImageMagick, MediaInfo, KTX, mpv), document converters, archive utilities, and network and graphics diagnostics. Use commands on `PATH`; there is no need to search `/nix/store` for these executables. FFmpeg decodes on the GPU's NVDEC (`-hwaccel cuda` and the `*_cuvid` decoders), and `python3` has PyAV built against it; `nvdec-check` decodes a test clip with both and reports success or the failing step. `mpvpaper` and `swaybg` are available for testing wallpapers on the sandbox display. GCC remains the default C compiler; invoke `clang` explicitly when needed.

Orca's CLI is `orca-ide` (or `$ORCA_CLI_COMMAND` when Orca set it). It reaches the desktop through a relay on the host, which holds Orca's token; `~/.config/orca` here is the sandbox's own small profile naming that relay, not the desktop's. The relay forwards a reviewed list of methods, always as this sandbox's own Orca session: listings, `worktree current` and `ps`, `skills get`, mail (with `--chat`, `--item` and `--file`), Runs, Tasks, Dispatches, terminals and worktrees that are yours or your workers' (recursively), in a bot's sandbox that bot's items, connectors, Composio, Google, automations and webhooks, and read-only, every bot's chats, items, work lists and tool lists. `send` and `reply` take `--on` for paired servers. Automations also run in worktrees you or your workers made, as any sandbox agent and model. `--file` takes files under the directories shared at the same path (`~/projects`, `~/orca/workspaces`, `~/Downloads`, `~/.orca/bots`, `~/nix`); the relay copies them for Orca, so copy a file from `/tmp` into the worktree first. `worktree set --worktree <id> --parent-worktree <yours>` takes over another worktree; `worktree rm` takes only yours and your workers'. It refuses with `forbidden` every other method or parameter, including anything that runs commands or drives apps on the host (`terminal create` and `send`, `agent launch`, `computer`), settings, accounts, plugins, connector and Google sign-in, automation prechecks and launch arguments, transcripts, other agents' Dispatches and terminals, and `--from` naming anyone else; don't look for a way around a refusal. Workers start only as `claude`, `codex`, `antigravity` or `opencode`, and new worktrees skip their setup scripts. Orca's browser shows the human your preview: `orca tab create --url $AGENT_PREVIEW_URL_<port>` opens it in an isolated profile, and `tab list`, `goto`, `close`, `screenshot`, `snapshot`, `eval`, `click` and the other page commands work on tabs you opened (the last one by default) while they still show your preview. `upload` takes files like `--file`, `download` saves to an absolute path in your worktree, and the clipboard is the host's; cookies and storage are refused. Test pages with the sandbox's own Chromium or Playwright; use `orca tab` for evidence of what the human sees. In a sandbox Orca reaches over SSH, `~/.orca-relay/bin/orca` is that bridge instead. Do not launch an Orca Electron binary from `/nix/store` for CLI commands. Worktree cleanup must target only the requested worktree, including its Orca state when managed by Orca.

Blender (Cycles with CUDA and OptiX) is installed. Chromium is installed with its own sandbox off, since the container can't run it: open pages on the display with `swaymsg exec -- chromium <url>`, or render one without a window with `chromium --headless --screenshot=<file> --window-size=W,H <url>`. The Playwright MCP server drives its own Chromium, shown on the display, and the `playwright` CLI is installed. Nix talks to the host daemon, as an untrusted client. The store is the host's: never run `nix-collect-garbage`, `nix store gc`, `nix store delete` or `nix store optimise`, since they act on the host's whole store.

Playwright works from plain Node scripts: `require("playwright")` resolves, and its browsers, including WebKit's GStreamer plugins for `<video>`, are configured in the environment. Playwright's default headless Chromium renders WebGL with SwiftShader, whose slow frames, ReadPixels stalls and input delay fail gesture and animation tests falsely. For GPU rendering, launch it through the `sandbox-playwright` module, which runs the full Chromium in new headless mode on ANGLE's Vulkan backend, with or without a display:

- Script: `const { chromium } = require("sandbox-playwright"); const browser = await chromium.launch({ headless: true });`
- A project's own Playwright: `chromium.launch(require("sandbox-playwright").chromiumLaunchOptions({ headless: true }))`
- `@playwright/test` config: spread `require("sandbox-playwright").use` into the Chromium project's `use`

The Playwright MCP's browser gets the same options. Without a Vulkan GPU, both warn and fall back to SwiftShader. Headed WebKit can't launch, since nixpkgs ships only WebKit's headless WPE MiniBrowser; run WebKit headless. `ssh` is installed for reaching remote hosts; see [Network](#network).

There is no apt. Prebuilt Linux binaries (a downloaded release, an npm or pip package's bundled executable) run through nix-ld, whose library set covers glibc, libstdc++, zlib, OpenSSL, curl, libffi, SQLite, GLib, Mesa, Vulkan, X11 and Wayland. Get a one-off tool from nixpkgs rather than searching `/nix/store`, and always single-quote the flake reference, since zsh treats `#` as a glob:

- One command: `nix run 'nixpkgs#<package>' -- <args>`, for example `nix run 'nixpkgs#dmidecode' -- --help`. It runs the package's main program.
- Several tools together, or a binary named differently from its package: `nix shell 'nixpkgs#a' 'nixpkgs#b' -c <command>`, for example `nix shell 'nixpkgs#sqlite' 'nixpkgs#jq' -c sh -c 'sqlite3 -json db.sqlite "select 1" | jq .'`.
- Find a package's name with `nix search nixpkgs <word>`. `nix-shell -p <package>` also works; `NIX_PATH` points at the flake's pinned nixpkgs.
- Python packages from PyPI, especially wheels with C or C++ extensions (numpy, Pillow, OpenCV, torch): use `uv`, not the Nix Python's pip. `uv venv` and `uv run --with numpy script.py` use uv's own managed Python, which runs through nix-ld so the wheels find libstdc++; a venv made from the Nix `python3` cannot. Prefer nixpkgs for command-line tools and uv for importable Python libraries or a project's own `pyproject.toml`. For Node, use the project's lockfile or `npx`.
- Version-specific toolchains (a project's Node, pnpm, Go or Rust) come from its own dev shell (`nix develop`) or lockfile, not the sandbox's.

`$DEV_BIN` holds the tools agents built and installed with `dev-bin install`, as `dev-<name>`, and is on `PATH` after the image's own tools. It is mounted read-only: `dev-bin install <built-binary>` asks a host-side server of this sandbox's own to copy the file, which it does only from this sandbox's worktree (and the main checkout a linked worktree builds into), recording the sandbox in `dev-bin list`. A sandbox can only replace tools a sandbox of the same repository installed, never the host's or unmanaged files, and up to 64 tools and 4 GiB in all; `--allow-shadow` and `dev-bin remove` are host-only, so ask Tohru for those.

Also installed: `flock` and `setsid` (util-linux), Lua 5.4 as `lua` and `lua5.4`, PostgreSQL's `initdb`, `pg_ctl`, `postgres` and `psql`, `redis-server` and `redis-cli`, and `tomli_w` in the Nix `python3`. Run databases as your own user in a scratch directory, listening on a Unix socket there. `docker` and `docker compose` are installed only to render and check Compose files: the sandbox has no Docker engine, so stacks and fresh sandboxes go through `sandbox-runner` (see [Disposable sandboxes and Compose stacks](#disposable-sandboxes-and-compose-stacks)).

`sandbox-smoke` checks a sandbox end to end: the tools above, `require('playwright')`, uv wheels, `nix run`, Chromium's WebGL renderer on ANGLE Vulkan, WebKit decoding a local video, and `sandbox-display` with a `grim` capture. `--full` adds the CPU torch wheel. It also says whether this sandbox's image is older than the one the host now installs; a session picks up a new image only when it restarts.

nvcc and the CUDA toolkit aren't on `PATH`. For a CUDA build, such as a crate using candle or cudarc, enter the Nix repo's CUDA shell: `nix develop /home/jesse/nix#cuda`, or `nix develop /home/jesse/nix#cuda -c cargo build --features cuda`. It carries the CUDA release the host driver supports, sets `CUDA_PATH`, `CUDA_ROOT` and `CUDA_COMPUTE_CAP=120` for the RTX 5090, and puts the driver and toolkit libraries on `LD_LIBRARY_PATH`, so run the binaries it builds from inside it too.

Every sandbox runs in Steam mode: Docker's seccomp filter and its `/proc` masking are off, so bubblewrap and anything built on it, such as Steam, Proton's pressure-vessel and `buildFHSEnv` programs, run here (`cat /proc/self/status | grep Seccomp` shows `0`). Start the Steam client with `swaymsg exec -- sandbox-steam`, which brings the display up and points Steam at sway's Xwayland, and set the game’s Steam launch options to `sandbox-steam-game %command%` before launching it with `swaymsg exec -- sandbox-steam -applaunch <appid>`. `sandbox-steam-game` starts the game without Steam's overlay in `LD_PRELOAD`, which fails to load in the sandbox. `sandbox-steam` starts Steam in offline mode whenever a saved login allows it, so the game doesn't take the account's one game session from the human playing on the host; it says which mode it used, and a client that is already running keeps its mode until `sandbox-steam -shutdown`. Use `sandbox-steam --online` only when a game can't run offline, and tell the human first, since an online launch ends a game they're playing on the host. The human signs in to Steam themselves: if it opens at the sign-in screen or account picker, stop and ask them to sign in with "Remember me" checked through **Open display** on your tab in Orca (or a VNC client at `$AGENT_SANDBOX_VNC_URL`), then wait until they confirm. That client stays online, so before launching a game, quit it with `sandbox-steam -shutdown` and start it again with `swaymsg exec -- sandbox-steam`, which then starts offline. Never type or ask for their Steam credentials. The Steam client, its saved login and compatibility prefixes live in the shared sandbox home, so every sandbox uses the same login; Steam clients in two sandboxes at once would share that state without seeing each other, so check with the human before starting one while another agent is running a game. The few worktrees with a private home have their own client, login and prefixes. The launcher copies host app manifests into the home’s `~/.local/share/Steam`, whose `steamapps/common` and `steamapps/workshop` mounts are the host's own game library and Workshop content, read-write. A mod you install, swap or remove there changes the game the human plays on the host, so keep the original of every file you replace, put it back when the task doesn't need the change kept, and report what you changed. The copied manifests are set to update only on launch, so the client does not update shared games in the background. The launcher seeds empty tool directories from installed host Proton and runtime tools, and the sandbox copy of Proton Hotfix gets the E-Day NVIDIA and NVAPI settings. Don't verify or update a shared game from the sandbox, and don't launch one that needs an update: the sandbox client's manifests are private copies, so the host's Steam would no longer match the files. Ask the human to update it in host Steam instead, and to install any other Proton or runtime there, since one the sandbox client installs lands in the host's library. Whenever you launch a game, also run `game-stream start` and give the human the Owner URL it prints; they can reopen it with **Open game stream** on your tab in Orca. Run `game-stream stop` when they're done, the game exits or the task ends: it ends the stream and changes the key, so the URL stops working, since whoever holds it can start the stream and send input until then (the `game-stream` skill covers it).

All sandboxes share a 64G memory limit, and 74G together with the host's Nix builds; past either the kernel kills the largest process. CPU contention between builds is fine, but memory is shared: start another cargo build or test, including across subagents and separate target dirs, only when both `/run/agent-sandbox-cgroup` (the sandboxes) and `/run/agent-cgroup` (sandboxes plus Nix builds) leave 20G, counting each as `memory.max - memory.current` plus `memory.stat`'s `inactive_file`, since linking peaks there. Check just before starting. If `/run/agent-cgroup` is missing, the sandbox predates it: require 44G in the sandbox slice instead, reserving Nix's headroom.

Read live shared memory stats from `/run/agent-sandbox-cgroup`, a read-only mount of the host's sandbox slice. `/run/agent-cgroup` is the same for its parent, which also holds the host's Nix builds. `memory.max` and `memory.current` give the RAM limit and aggregate usage in bytes across all sandboxes; `memory.swap.max` and `memory.swap.current` give the separate swap limit and usage. `memory.max - memory.current` estimates headroom before the shared limit, but reclaimable cache can be freed and other agents can consume it concurrently. `free` and `/proc/meminfo` report host memory, while `/sys/fs/cgroup` shows only this container and hides the parent limit. Check `memory.stat` for cache and shmem usage, and `memory.events` and `memory.pressure` for reclaim/OOM activity and stalls.

Cargo compiles through sccache, whose cache at `~/.cache/sccache` every sandbox shares, so a new worktree reuses the dependency crates another one already built. Don't delete it as scratch.

Ordinary sandboxes, bots' included, run as the same user and share the home's download caches: Cargo's registry and Git databases, npm's `~/.npm/_cacache` and pnpm's metadata in `~/.cache/pnpm`. The weekly wipe keeps them, dropping entries older than 30 days and the oldest beyond 10 GiB per cache, and removes unpacked sources, Git checkouts, `npx` and `pnpm dlx` packages and installed tools. Corepack runs offline. The sandbox configures pnpm to keep using the Nix-packaged release when a project pins another version. pnpm's content-addressed store is `.pnpm-store` at the root of the mount the project is on, `~/orca/workspaces/.pnpm-store` or `~/projects/.pnpm-store`, so `pnpm install --frozen-lockfile --prefer-offline` hardlinks packages instead of downloading or copying them. A worktree with a private home keeps all of these caches, pnpm's store included, in that home. A worktree's `node_modules` and `target/` are usable from any sandbox: run a builder's tests and lints in place rather than reinstalling, and don't delete or rebuild their dependencies while someone may be reviewing them.

## Reverse engineering

The desktop's reverse-engineering toolkit is installed: Ghidra 12.2, REA (`rea`), radare2 and rizin, gdb (every target, with `gef`), LLDB, strace, ltrace, uftrace, Frida's tools, binwalk, ImHex, PE-bear, `pev`, Detect It Easy (`diec`), ILSpy (`ilspycmd`), UPX, YARA and YARA-X, checksec, ROPgadget, innoextract, cabextract, osslsigncode, protontricks, tcpdump, tshark, ngrep, mitmproxy and pasta. Claude Code, Codex and OpenCode have the MCP servers `rea` (with the `reverse-engineer-anything` skill), `ghidra` (pyghidra-mcp) and `radare2` (r2mcp). REA's and Ghidra's servers start on their first tool call, so the first call takes a few seconds longer; Ghidra analysis of a large binary takes minutes.

On `home`, the sandbox includes the `zword` CLI and its MCP server for Claude Code, Codex, Antigravity and OpenCode 2. Copy samples into `~/zword/samples` in the sandbox and pass paths relative to that directory. Run `zword catalog --store ~/zword/store` to list the server's results.

The container has no capabilities, and the host's Yama `ptrace_scope` is 1:

- strace, gdb, LLDB and Frida attach to processes they start (`strace -f -- cmd`, `gdb --args cmd`, `frida -f cmd`) and to processes inside a user namespace this sandbox created, which includes every Proton game under Steam's pressure-vessel. Attaching to another plain process in the container fails with `EPERM`; start it under the tracer instead.
- tcpdump and tshark can't open a raw socket in the container's network. Capture inside a namespace of its own with pasta, which needs no capability: `pasta --config-net -- sh -c 'tcpdump -i any -w /tmp/out.pcap & exec cmd'`, or `pasta --config-net --pcap /tmp/out.pcap -- cmd`. Inside it, `127.0.0.1` is the namespace's own, so the egress proxy needs `-T 3128`. A Steam game can run there with `pasta ... -- sandbox-steam-game %command%` in its launch options.

## Disposable sandboxes and Compose stacks

`sandbox-runner` asks a host-side runner, private to this sandbox, to start things on the host's Docker engine. Everything it starts belongs to this sandbox: another sandbox can't see or touch it, and it is removed when this sandbox exits or after 12 idle hours. Each sandbox may run 4 disposable sandboxes, 4 stacks and 4 candidate images at once.

A disposable sandbox is a fresh sibling with one Git worktree shared read-write at the same path, its own empty home, the GPU, and its own VNC and preview ports. It has no logins and none of the other shared directories, and it doesn't run Steam: it keeps Docker's seccomp profile, with the additions in the Nix repo's `pkgs/agent-sandbox/seccomp-additions.json`, and sits behind the egress proxy on its internal network.

- `sandbox-runner sandbox launch [--worktree DIR] [--display] [--no-gpu]` starts one from this sandbox's image and prints its ID, address, VNC and preview URLs.
- To review a sandbox image change, build it and launch from the result: `sandbox-runner sandbox launch --build "$(nix build --no-link --print-out-paths .#agent-sandbox.image)"`. `sandbox-runner image load <path>` loads one without launching. A candidate is removed with the last disposable sandbox started from it, and launching again reloads it.
- `sandbox-runner sandbox exec ID [--cwd DIR] [--env NAME=VALUE] [--timeout S] -- COMMAND...` runs a command there and exits with its status, for example `sandbox-runner sandbox exec ID -- sandbox-smoke`.
- `sandbox-runner sandbox logs ID` and `sandbox-runner sandbox rm ID`; `sandbox-runner ls` lists what this sandbox owns.

A stack runs a project's Compose file. The file is rendered here with `docker compose config`, so `.env`, profiles and variables work as usual, and the host checks the result against an allowlist before running it.

- `sandbox-runner compose [-f FILE]... [--profile P] [--name NAME] up [--build] [--wait] [--runtime runsc|runc] [SERVICE...]`, then `ps`, `logs [SERVICE...]`, `exec SERVICE [--timeout S] -- COMMAND...`, `build` and `down`. An `exec` that times out restarts the service's container to stop the command. `down` also removes the stack's volumes, networks and built images.
- Stacks run under gVisor (`runsc`), a user-space kernel that keeps the containers off the host kernel, apart from their sockets, which use the host network stack inside each container's own network namespace so Docker's DNS works. A stack that wasn't running and fails to come up under it has its containers removed, keeping volumes and built images, and comes up again on `runc` with a warning; it stays on `runc` until `down`. A failed `up` of a stack that is already running never falls back. `--runtime runsc` keeps gVisor and shows its failure (and is refused when the host has no gVisor), and `--runtime runc` skips it. gVisor's file I/O and syscalls are slower (about 2x for small-file work, 6x per syscall; CPU-bound work is unaffected), and `up` prints the runtime it used.
- `up` and `ps` print each service's address. This sandbox joins the stack's networks, so reach services at those addresses (`psql -h <postgres address>`); published ports bind only the host's loopback, which a sandbox can't reach.
- Refused: privileged mode (also on `post_start` and `pre_stop` hooks), added capabilities, devices and GPUs, host or other containers' namespaces, relaxed `security_opt`, external or custom-named volumes and networks, volume driver options, bind mounts or build contexts outside the worktree or through a symlink, secrets from the host environment, build SSH and host networking, `container_name` and sandbox images. Every container gets `no-new-privileges`, the sandboxes' memory slice, a pids limit and `restart: no`. The error names the key to drop.

## Network

The sandbox has a Docker bridge of its own with a direct route out, which Steam needs, and the host's egress proxy, which `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` (and their lowercase forms) point at, `http://127.0.0.1:3128`; `$AGENT_SANDBOX_EGRESS` is `direct`. Tools that honour those variables go through the proxy: curl, git, Nix, cargo, uv, pip, Node's `fetch` (with `NODE_USE_ENV_PROXY=1`), Codex, Claude and Chromium through `sandbox-playwright` all do, and `ssh` goes through it on its own. Clients that ignore them go out directly, and `sandbox-steam` starts Steam without them. The proxy logs every host and port it carries, and once the owner enforces the allowlist, hosts not on it get `403`; tell the human which host you needed rather than working around it through the direct route. Private and LAN addresses (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`) are refused through the proxy in every mode with `502`, apart from this sandbox's own Docker network and what the owner lists in `agentBroker.egress.allowPrivate`, which on `home` is only the media host's HTTP service, `192.168.1.200:18765`; every other LAN address and port is refused. The host's own addresses are refused except every running sandbox's preview ports, the gallery hub's `8070` and `8071`, and services the host runs in the preview range `18080`–`20999` (test fixtures, for example), all on its LAN address; link-local addresses and the router (the host's default gateway) always are. Some hosts have a credential the proxy adds on the way out, so a request to them works without a token in the sandbox; a `503` with `credential_unavailable` means the owner hasn't added it yet. Sandboxes don't push to GitHub: commit on your branch and report it to Tohru, who pushes. `fal` runs allowlisted fal.ai models through a host broker that holds the key and enforces spend caps, only when the user asks for fal (see the `fal` skill). A bot's sandbox also gets its own mailbox through `agent-mail`, a host broker that holds the mail credential (see the `agent-mail` skill); worker sandboxes have none, and nothing in a sandbox can reach Fastmail's API directly with a credential. Without `$AGENT_SANDBOX_EGRESS` (a host without the proxy), there is only the direct route. Compose stacks' containers have no outbound network at runtime, and `RUN` steps in their builds may not either. Stack services are reached directly (`NO_PROXY` covers Docker's `172.16.0.0/12`), so use the addresses `sandbox-runner` prints rather than container names. Node, Python's `urllib`, `httpx` and `aiohttp` ignore that CIDR entry and send those addresses to the proxy, which allows this sandbox's stacks and no other sandbox's. Disposable siblings run on the proxy's internal network, which this sandbox isn't on, so reach their servers by their preview URLs. Other sandboxes' preview URLs, siblings' included, work through the proxy; a direct connection to them, from a client that ignores the proxy variables, is dropped. Siblings never run Steam.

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

Claude Code, Codex, Antigravity (`agy`) and OpenCode have an `unreal-mcp` connection configured.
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

Epic recommends 32G for one editor, nearly half the 64G limit all sandboxes share.
Avoid simultaneous editors and heavy builds; a full source-engine build needs a separately sized
environment. Preserve the installed engine and reusable shader cache when cleaning
up a task, and report their size. See `docs/unreal-sandbox.md` in the Nix repo.

## s&box

The shared s&box SDK is mounted read-only at `/opt/sbox`, and `sbox-cli`, `sbox-dev` (editor), `sbox` (game) and `sbox-server` on `PATH` run it, the last three each in a writable overlay of its own. Never run the SDK's executables directly or copy the SDK. The `sbox` skill covers launching the editor offline with MCP and driving it through `sbox-cli`. Their compiled shaders, Vulkan pipeline caches and C# assemblies persist in `~/.cache/sbox`, shared by every sandbox, and the NVIDIA driver's shader cache in `~/.cache/nvidia`.

## Disk

`~/projects` is on the host's disk, so anything you leave behind stays there. `/tmp` is on the host's disk too, and is deleted when the sandbox exits.

Agents here run without permission prompts, but Claude Code still asks before an `rm` or `rmdir` that targets the working directory, one of its parents, `$HOME`, a top-level directory or a glob such as `dir/*`. Name the files or subdirectories to delete instead, for example `rm -rf target build` rather than `rm -rf ./*`.

- When a task finishes, delete the target dirs, worktrees, venvs, databases and other scratch you created for it. Leave only what the human needs to keep working.
- Before finishing, check what you added with `du -sh` and report anything over a few GB that you kept.

## Local model storage

Sandboxes on `home` mount `$MODEL_ROOT`, available SSD model stores, and the
reachable media store read-only. For GPU jobs, use
`local-models run ALIAS -- COMMAND` and load from `$MODEL_LOAD_ROOT/ALIAS`
inside the command. The launcher prefers a complete, current copy on the
install SSD, then on the scratch SSD, and leases that copy until the command
exits. If neither SSD has a usable copy, the command reads from media and
asks the host to copy the model to the scratch SSD for later loads; when that
copy is already under way, it waits for it instead. While the
command reads its weights, `local-models run` prints progress every 30 s (an
estimate of how much reached memory, total, rate, ETA, or how long nothing more
has arrived); use it to tell a slow load from a hang. `local-models status`
shows what each SSD holds and why.
Direct `$MODEL_ROOT/by-name` aliases read from media. `MODEL_ROOT`,
`HF_HUB_CACHE`, `IMG2VIDEO_MODELS`, and `SAM` are set explicitly. Put runtime
and compilation caches outside the model mounts.
Read `$MODEL_ROOT/catalog.json`, `readiness.json`, `README.md` and the model's
`$MODEL_ROOT/extras/<alias>/USAGE.md` before use.
Host synchronization is asynchronous; catalog membership is not installation.
Existing containers must be recreated to receive this mount. If the catalog is
absent, the host integration has not been deployed. Request missing aliases with
`systemctl --user start local-models-sync.service` **on the host**. Do not run a
sandbox downloader or look for a token; the host credential is never mounted.
The shared global agent instructions include the local-models policy.

OpenCode's `local-basalt` provider works here as on the host: the sandbox's
`127.0.0.1:8742` reaches the host's Basalt A3B listener through a read-only
socket at `/run/basalt-a3b-bridge`, which adds the host's key and forwards
only chat, completion and model-list requests. The first request loads the
model on demand.
