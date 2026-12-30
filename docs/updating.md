# Updating

Most inputs follow a branch and move with `nix flake update`. A few are pinned
to an exact `rev` in `flake.nix`, or have to move together with something
else. `nix flake update` doesn't move a pin like that, and bumping it by hand
without its partners gives a build error at best and a broken desktop at worst.

This file is the reference for every update rule, and `CLAUDE.md` imports it.

## Routine update

Nothing updates `flake.lock` on a schedule. Update it by hand on a branch,
check it, commit it, then land it on `home`:

```sh
nix flake update
git commit -m "flake.lock: update" flake.lock
nix-land <branch> --expect <sha>   # the commit's full SHA
```

After merging in a temporary clone, `nix-land` validates the flake and builds
only `no-committed-secrets`, `betterleaks-allowlist`, `rust-lints-library`
and `ts-lints`. Both lint targets are build-only. It builds `home` separately,
pushes `main` and switches to the prepared system. Build `mac-vm`, `media` and
`pi` before switching them. Use `nh os switch --ask` to see the package diff.

Workers skip full suites for landing. Run individual tests on demand when
they cover your change, for example `nix build '.#nix-land.tests.landing'`,
`nix build '.#ts-lints.tests.unit'` or `nix build '.#orca-ade.tests.vitest'`.

The out-links in `~/.local/state/nix-land` keep the last check batch and
direct home build alive across garbage collections. Each new build replaces
the corresponding links. Prepared systems stay rooted through activation,
then the system profile retains them. Each home generation also keeps its
direct flake inputs and the build inputs of the Rust flakes.

The [Check workflow](../.github/workflows/check.yml) runs on pushes to `main`
and on pull requests. On each system it evaluates every host and builds
`nix build '.#hosted-checks'` for every flake check except the hosts, whose closures
are too large for GitHub's runners, and those `notHosted` in
[`flake/checks.nix`](../flake/checks.nix) names with a reason. It can't read the private
[`tohru-assistant`](#tohru) input, so it evaluates `home` with a stub of its options.

`home` defaults to up to two Nix builds with 12 cores each for ordinary builds; `nix-land` and `host-switch` size each build dynamically up to ~90% of CPU from live memory headroom inside nix-daemon's 32G MemoryHigh / 38G MemoryMax, falling back to `--max-jobs 1 --cores 4` on cgroup OOM.

CUDA packages come from `pkgs.pkgsWithCuda`, the release imported with
`cudaSupport = true`, which `cache.nixos-cuda.org` builds for the release
branch. Overriding `cudaSupport` on one package, or changing its CUDA
architectures, gives a derivation that cache never built, and `home` compiles
it. After a release bump, check with `nix build --dry-run` that Blender,
torch, ctranslate2 and llama.cpp are fetched rather than built.

CUDA code this repository compiles itself (Basalt and its aktor fork) takes
`cudaPackages` and its `flags` from `pkgs.pkgsForGpu`, the release imported
with `cudaCapabilities = [ "12.0" ]` and no forward-compatible PTX, so it builds
for the RTX 5090 alone. The `cuda` dev shell's `CUDA_COMPUTE_CAP` comes from
the same place. Point any new CUDA package we build at it rather than setting
architectures in the package.

`llama-cpp-cuda`, which serves Qwen 4's llama.cpp fallback, is
`nixpkgs-unstable`'s llama.cpp built with CUDA, so any update that moves
`nixpkgs-unstable` can move it. `checks.<system>.qwen-prompt` only builds it:
a release that renames or drops the MTP draft, `--mmproj` or Q4_0 KV cache
arguments in [`pkgs/qwen-prompt/models.ts`](../pkgs/qwen-prompt/models.ts)
fails only once Qwen 4 loads. After such an update, load it on llama.cpp with
a one-line prompt, `qwen-prompt --llama --prompt-file <file>`, and check that
it answers; a failed load leaves llama-server's error in the session log under
`~/.local/state/qwen-prompt/`.

## Inputs that move as a unit

### The release

`nixpkgs`, `home-manager` and `catppuccin` all follow
branches for the same NixOS release. To change release, move all three to the new
release's branches in one commit. A new release can also break the Eisvogel pin
in [Pins outside `flake.lock`](#pins-outside-flakelock), which depends on its
TeX Live.

Firefox's Catppuccin theme is a copy of the catppuccin port's mocha/mauve
theme in [`users/jesse/catppuccin-firefox/`](../users/jesse/catppuccin-firefox),
because the port builds it during evaluation. When a catppuccin bump changes
the port, regenerate it with
`jq '{mocha: {mauve: .mocha.mauve}}' "$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake (toString ./.)).inputs.catppuccin.packages.x86_64-linux.firefox')/themes.json"`.

`nixpkgs-unstable` doesn't follow the release. It supplies `pkgs.unstable` for
the few packages that need something newer.

### Hyprland

`nixpkgs-hyprland` pins the compositor, portal and screenshot freezer (`hyprpicker`)
together. Hyprland 0.57 changed screencopy transforms; the release nixpkgs'
hyprpicker 0.4.7 rotates frozen content incorrectly on portrait outputs. The
coupled 0.4.8 uses ext-image-copy-capture instead. Grimblast's wrapped PATH must
use that coupled picker, including for `--freeze` region selection. See
[the upstream regression](https://github.com/hyprwm/Hyprland/discussions/16707)
and [the capture-protocol migration](https://github.com/hyprwm/hyprpicker/commit/7bb69515f2c4).

The `tohru` input's
plugin (focus dips, title bars, chooser sheets and launcher recession) is built
against the exact host Hyprland package, and its own `hyprland-nixpkgs` input
follows `nixpkgs-hyprland`. The desktop assertion in
`users/jesse/hyprland-desktop/hyprland/default.nix` and the plugin package
require 0.57.2. The desktop runs nixpkgs' Hyprland unpatched: 0.57 includes the
first-frame tearing fix (Hyprland PR 16572) that `home` used to carry as a patch.

To upgrade, move `nixpkgs-hyprland` to the revision Tohru's
`hyprland/UPSTREAM.md` reviewed, then `nix flake update tohru`. Review the
plugin in the Tohru repository against the same pinned headers; a successful
compile alone does not establish compatibility. Check `look.lua` against any
config keys or animation leaves the plugin renames, and its Lua configuration
against compositor API changes. Check chooser opening/closing from Firefox on
both normal and rotated monitors, title-bar maximize/unload, launcher recession
without damage artifacts, and live tearing in a game, including cursor/DRM
restrictions. Rebase `pkgs/agent-sandbox/aquamarine-nested.patch` against the
coupled Aquamarine, verify `NESTED-1` with the plugin loaded, update version
assertions, and build `home` before activation.

Also check Super+P's frozen selection on portrait and landscape outputs: the
overlay must retain each output's orientation, and the saved/copy image must
match the selected area. Include a selection spanning both outputs.

### Tohru

The `tohru` flake input (`github:malinoskj2/tohru`) supplies the shell, its Home
Manager module and the compositor plugin. `users/jesse/hyprland-desktop/tohru.nix`
enables it with its systemd user services (bar, session menu, launcher and the
only notification daemon) and sets `bar.preferred_output` to the main monitor.
The flake's own package is used, so its pinned nixpkgs keeps the Pleamar build
cached. It exports x86_64-linux and aarch64-linux; `mac-vm` builds it without
the voice service (`programs.tohru.assistant.voice.enable = false`), and the
plugin leaves out its focus dips and chooser sheet off x86_64, where Hyprland
can't hook functions, so `look.lua` only configures them on x86_64. Update with
`nix flake update tohru`, then build `home`, and `mac-vm` on aarch64.

`tohru-assistant` is the assistant as its own app, in a private repository, pinned to an
exact `rev`. Only
[`tohru-assistant.nix`](../users/jesse/hyprland-desktop/tohru-assistant.nix), which the
`home` profile imports, uses it, so `mac-vm`, `media`, `pi` and the hosted checks' builds
never fetch it. On `home`, the bar and the app share two managed settings.
`assistant.host = "app"` hands the microphone, alerts and chat to the app, and
`assistant.orca_transport = "stock"` uses Orca's `agent` commands. Keep these together.
The bar's built-in assistant needs the old Orca patches. When switching from that build,
restart Orca after switching `home` and use Orca's own window until it is back.
Use the app's `desktop/src/assistant/soul-stock.md` for the bot's Desktop & Voice
Interface section when making that change.

Move it with `tohru` when either changes the settings or the claim protocol they share: a
bar from before `assistant.host` never starts its assistant beside the app. The app brings
its own `nixpkgs`, `crane` and `tohru` revisions, of which it uses only the patched Pleamar
runtime, so moving `tohru` alone leaves the app's runtime as it is. To move it, change
`rev` and run `nix flake lock`.

To evaluate or build, Nix fetches it over SSH, only when the locked source isn't in the store:

- On `home`, with the key in Jesse's session agent. `host-switch` builds as Jesse from a
  system service, so it is given that agent's socket.
- In an agent sandbox, which has no GitHub login, from `~/projects/tohru-assistant`, through
  the URL rewrite in [`gitconfig`](../pkgs/agent-sandbox/gitconfig). The commit must exist
  there. `flake.lock`'s hash still decides what Nix accepts.
- On GitHub, never. The checks override it with
  [`tohru-assistant-stub`](../.github/tohru-assistant-stub/flake.nix), so they need no
  secret, work for forks and Dependabot, and can't publish the app's code. An option of the
  app's module that `home` starts to set goes in the stub too.

Elsewhere, `nix flake check` needs the same override.

A plain `nix flake update` fetches it too, even when its source is in the store, unless the
pinned commit is in your Nix Git cache. Its entry in `flake.lock` never changes, since `rev`
pins it and its own lock pins its inputs. Without access to it the whole update fails and
`flake.lock` stays as it was; name the other inputs instead:

```sh
nix flake update $(jq -r '.nodes.root.inputs | keys[] | select(. != "tohru-assistant")' flake.lock)
```

This repository is public, so `flake.nix` and `flake.lock` show the private
repository's name, the pinned commit, its date and source hash, and its own inputs.
`shallow = true` keeps the commit count out.

Effect settings live in `hyprland/look.lua`. The plugin registers its animation
leaves only once it is loaded, which at startup is after the configuration has
run, so `look.lua` sets them through `pcall` and again on `hyprland.start`.

The rest of the desktop is standard Hyprland tooling:

- hyprlock locks, through `session-lock` (`lock.nix`), which also sets logind's
  `LockedHint` so `wallpaper-autopause` pauses behind it.
- hypridle keeps the old timeouts: lock after 30 minutes, screens off a minute
  into a lock, suspend after 2 hours or 90 minutes into a lock, and lock before
  sleep. There is no pre-action fade and no caffeine toggle.
- hyprpolkitagent is the only polkit agent.
- Super+P runs `grimblast --notify --freeze copysave area` into
  `~/Pictures/Screenshots`.
- Video wallpapers are played by Tohru's wallpaper owner (`tohru-wallpaper.service`,
  `wallpaper.nix`) through mpvpaper-vk, so the bar's wallpaper panel lists and switches
  them. Assignments persist in `~/.local/state/wallpaper/assignments.json`; a monitor
  without a playable one gets a random video from `wallpaper-randomize --missing`, before
  the owner starts, when `wallpaper-autopause` starts and when Hyprland adds a monitor. `wallpaper-autopause` pauses them
  through `tohru-wallpaper pause`. After a `tohru` update, check that the panel lists
  the videos, that a choice survives `systemctl --user restart tohru-wallpaper`, and that
  the owner still accepts the options in `wallpaper.nix`.

j2bar's game engine and workspace-5 audio worker are gone; games run without a
limiter. `~/.config/j2bar` and j2bar's state are left in place for rollback.

### Firefox

`nixpkgs-firefox` is an exact nixpkgs commit, and `wavefox` is the WaveFox
release for that Firefox major version. Move them together. Then open Firefox
and check what [`users/jesse/firefox.nix`](../users/jesse/firefox.nix) depends
on: the Nova setting, the imported WaveFox CSS, the cascade-layer order and the
transparent chrome. Since Firefox 159 it also needs the local horizontal-tab overrides for
the inset rounded content frame, navigation spacing, hidden sidebar toggle,
fallback tab icon and translucent selected tab. Check normal, maximized and
fullscreen windows when moving these.
A Firefox or WaveFox UI change can break any of them
without a build error.

[`users/jesse/arrpc/`](../users/jesse/arrpc) also adds an AutoConfig file to
Firefox that registers a window actor on discord.com, which runs arRPC's bridge
mod from one pinned arRPC commit in the page. With arRPC running, open
discord.com and check that `journalctl --user -u arRPC` logs `web connected`
once, without a Local Network Access prompt, and that an RPC client's activity
shows on your profile. Process scanning is off (`ARRPC_NO_PROCESS_SCANNING`),
so only programs that use Discord's RPC show there. Firefox changes to AutoConfig, `registerWindowActor`
(including `safeForUntrustedWebProcess`) or the `LocalNetworkAccess` policy
fail silently. To move the bridge mod, change the commit in its URL and refresh
its hash, then rebase
[`bridge-mod.patch`](../users/jesse/arrpc/bridge-mod.patch). It matches
Discord's Flux dispatcher by its class's methods, because Discord's i18n
messages Proxy answers every property and wins upstream's duck-typed search.
That failure is silent too: the activity reaches the tab and shows nowhere.

[`users/jesse/discord-sentiment-shield/`](../users/jesse/discord-sentiment-shield)
installs the unsigned [Discord Sentiment Shield](../pkgs/discord-sentiment-shield)
extension through AutoConfig as a built-in add-on: it maps a `resource:` URL to the
package's extension directory and calls `AddonManager.maybeInstallBuiltinAddon` on
`final-ui-startup`, which skips the signature check only for that add-on. Bump the
version in its `package.json` whenever its manifest changes, since Firefox reinstalls a
built-in add-on only when the version does. After a Firefox update, check that
about:addons lists it as enabled and that a discord.com tab blurs a message from a
Shield user; a renamed or removed `maybeInstallBuiltinAddon` fails silently, leaving the
add-on missing.

### sops-nix

`sops-nix` follows its default branch with the release's nixpkgs, and moves
with `nix flake update`. [Secrets](secrets.md) depend on its
`useSystemdActivation` unit, `sops-install-secrets.service`, its
`system.build.sops-nix-manifest` and the manifest's JSON fields:
`hosts/common/optional/secret-store.nix` gives the unit an `ExecCondition`, so
a missing file or key withdraws everything instead of failing the switch, and
replaces its `ExecStart` with a wrapper that deploys only the secrets present
in the file. After an update, build `checks.x86_64-linux.secrets-eval` to verify
that invalid secret declarations fail evaluation.

## Inputs pinned to a commit

### `apple-fonts`

[Lyndeno/apple-fonts.nix](https://github.com/Lyndeno/apple-fonts.nix) records
hashes of Apple's `.dmg` downloads, but Apple replaces those files in place. A
machine that doesn't already have a file then fails with a hash mismatch, and
so does CI. To fix it, move the pinned commit to a recent one (upstream
refreshes the hashes daily), run `nix flake lock`, and rebuild the affected
font packages.

### `nixos-hardware`

This input supplies the Raspberry Pi 4 kernel and firmware handling for `pi`.
Treat a bump as a hardware change and test it on the device.

## Pins outside `flake.lock`

- **Kernel on `home`.** [`hosts/home/scheduler.nix`](../hosts/home/scheduler.nix)
  takes one kernel series, `linuxPackages_7_3`, rather than `linuxPackages_latest`.
  Move it to a maintained stable or longterm series on kernel.org (never an RC),
  once the NVIDIA open module and `ryzen_smu` build against it, and keep the previous
  generation in Limine until the new one has booted. The scheduler is the kernel's own
  EEVDF; nothing loads a sched_ext scheduler, so `/sys/kernel/sched_ext/state` reads
  `disabled`. The other hosts keep their release default or hardware kernels.
- **Nix and iets on workstations and sandboxes.**
  [`hosts/common/optional/iets.nix`](../hosts/common/optional/iets.nix) (imported by `home`
  and `mac-vm`) and `pkgs/agent-sandbox` run [iets](https://github.com/numtide/iets)
  in classic mode: `nix`, `nix-build`, `nix-instantiate`, `nix-shell` and `nix-eval-jobs` are
  iets, which runs the real Nix for anything it doesn't implement, and the daemon (`nix-daemon`
  invokes real `nix-2.36` directly) and every other command are `iets.classic.nix`, the release's
  `nixVersions.nix_2_36`. Move that to a newer `nixVersions` attribute only once iets names that
  release as its reference Nix (`referenceNix` in its `flake.nix`), since its fallback and
  divergence rules are written against one Nix release. The `iets` input follows
  `nixpkgs-unstable` and moves with `nix flake update`; iets builds from source, as
  `cache.numtide.com` isn't a substituter here. [`host-switch`](host-switch.md)
  sets `IETS_NIX_FALLBACK=always`, so real Nix evaluates and builds everything it activates: iets
  0.5.1 reads blobs through `git cat-file --batch` without checking their hashes, while real Nix
  refuses an object whose content doesn't match its ID. Once iets checks them too,
  `bash pkgs/host-switch/real-nix-test.sh` says so, and that setting is no longer needed for
  safety. `nix-land` and `nix-daemon` don't set it:
  `nix-land`'s batched check builds and `host-home` build run natively through iets, in a
  temporary clone whose fetch checked every hash (only `nix config show system` and its single
  `structure.nix` eval with `--no-update-lock-file` fall back automatically to real Nix). After
  an update, compare `nixosConfigurations.home.config.system.build.toplevel.drvPath` from
  iets's `nix eval` and from the real Nix (`$(cat <classic>/share/iets/real-nix-bin)/nix`): they
  must match, or `host-switch` refuses every landing, since `nix-land` evaluates with one and the
  service with the other.

  Keep iets at 0.5.1 or newer: older releases let a pure or restricted evaluation follow links out
  of the files it may read and open other local Git repositories, and could run programs named in a
  local repository's Git config. No host, sandbox, command or workflow here sets `restrict-eval` or
  `allowed-uris`. What they rely on is pure evaluation: `nix-land`'s builds and derivation and
  `host-switch`'s client get iets's, while `nix-land`'s `structure.nix` listing, the `host-switch`
  service and GitHub's checks get real Nix's. Nothing here calls `nix-eval-jobs`. If you turn
  `restrict-eval` on, by `--option`, `NIX_CONFIG` or `nix.conf`, know its limits:

  - iets enforces it in its own commands (`iets eval`, `iets build`), which never fall back, and
    under the classic names. There, a `builtins.getFlake` of a local repository that iets refuses
    goes to real Nix, which has looser rules, unless `IETS_NIX_FALLBACK=never` is set.
  - It is the caller's own setting and covers evaluation only, so it doesn't confine an agent
    sandbox: the sandbox can turn it off, and nix-daemon still fetches what its builds ask for.
  - Both modes trust the `.git` of the project being evaluated. Don't evaluate an unpacked archive
    from a stranger that contains one.

  Pure evaluation in iets also refuses `path:`, `file:` and `git+file:` inputs outside the project,
  even locked ones, which real Nix accepts; use `--impure` for a project you trust. After an update,
  check all of this with local fixtures, in both kinds of command:
  `IETS=<iets>/bin/iets node --test hosts/common/optional/iets.test.ts`.
- **NVIDIA driver on `home`.**
  [`hosts/home/nvidia.nix`](../hosts/home/nvidia.nix) builds the R620
  production driver, newer than the release's default. The version and every
  `sha256` change together. Copy them from the `production` entry of
  `pkgs/os-specific/linux/nvidia-x11/default.nix` in nixos-unstable, or from
  `new_feature` when a newer branch is wanted. 615 hitches the desktop when the
  memory clock changes; check a new driver against
  [nvidia-memory-clock.md](nvidia-memory-clock.md) and for input latency in a
  game.
  The `cuda` dev shell in [`flake/devshell.nix`](../flake/devshell.nix) takes the
  `cudaPackages` matching the CUDA version `nvidia-smi` reports for the driver;
  move it with the driver, then compile and run a small kernel in it.
- **Docker's runc.** Docker bundles its own runc, separate from `pkgs.runc`. The `pins`
  overlay in [`overlays/default.nix`](../overlays/default.nix) builds `docker_29`, which
  every Docker host runs, with runc 1.5.4 for CVE-2026-151720 (`tmpcopyup`, which Docker
  doesn't use) and CVE-2026-135844 (a huge `/etc/passwd` in an image), since nixpkgs still
  gives it 1.5.3. Evaluation fails once nixpkgs changes `runcRev` for `docker_29`: drop the
  override if the new version is 1.5.4 or newer on 1.5, or 1.6.1 or newer.
- **nvidia-vaapi-driver on `home`.** [`hosts/home/nvidia.nix`](../hosts/home/nvidia.nix)
  builds 0.0.19, newer than the release's, for Chromium's decode on the direct
  backend and AV1 streams that change resolution. Drop the override once the
  release reaches it. Orca's wrapper (`nvidiaVideoDecode` in
  [`pkgs/orca-ade/`](../pkgs/orca-ade)) adds upstream's Chrome features and
  `NVD_SINGLE_BUFFER=1`, which stays out of the session because it misleads
  per-plane importers such as mpv. A GUI that `orca open` starts cold gets them
  too: [`gui-launcher.patch`](../pkgs/orca-ade/gui-launcher.patch) has the CLI
  spawn that wrapper rather than the bare Electron binary it runs as, and the
  install check replays that launch. If upstream adds another way for the CLI
  to start the GUI, route it the same way. After a driver or Electron update, open a
  game stream in Orca and check its stats line says `GPU decode` and
  `nvidia-smi` lists Orca's GPU process; Firefox's decode is unaffected.
- **NVIDIA driver on `media`.** [`hosts/media/nvidia.nix`](../hosts/media/nvidia.nix)
  pins R595 595.112.13 for NVIDIA's CVE-2026-65152 fix, which the release's
  driver lacks. Drop the pin once the release's `production` entry reaches
  it. Its settings and persistenced sources aren't tagged on GitHub, so their
  hashes come from NVIDIA's `XFree86/<repo>/<repo>-<version>.tar.bz2`
  tarballs.
- **claude-code.** The `unstable` overlay in
  [`overlays/default.nix`](../overlays/default.nix) builds `nixpkgs-unstable`'s
  claude-code with the release's `alsa-lib`: the wrapper puts it on
  `LD_LIBRARY_PATH`, every command Claude runs inherits that, and once unstable
  moves to a newer glibc than the release's, its libasound fails to load in
  release programs such as mpv. Right after a release, both share a glibc and
  the override changes nothing, but keep it: unstable's next glibc brings the
  failure back. To run a release unstable doesn't have yet, give the override a
  `manifest` from
  `https://downloads.claude.ai/claude-code-releases/<version>/manifest.zst.json`,
  and drop it once `nixpkgs-unstable` catches up.
  After a Claude Code update, build
  `checks.<system>.agent-sandbox-claude-login`. It runs the real binary against
  a fake Anthropic and checks what [the login renewal](agent-sandbox-orca.md#claudes-login)
  relies on: Claude Code renews when the API refuses its token, spends a refresh
  token once across processes, and rereads its credentials file while running.
- **Codex.** The `unstable` overlay replaces `pkgs.unstable.codex` with
  OpenAI's static musl release build ([`overlays/codex/`](../overlays/codex)):
  the release's `codex-package-<musl target>.tar.gz`, unpacked as `$out` itself
  and left byte for byte as released (no fixup), since Codex finds
  `codex-package.json`, `codex-path/` and `codex-resources/` next to the `bin/`
  its `/proc/self/exe` is in, and the voice runtime's `manifest.json` records the
  files' hashes. Every wrapper must `exec` the store's `bin/codex`, never a
  copy. The app-server daemon (`daemon_auto_start`) refuses to start from a CLI
  without that package; it copies it to
  `$CODEX_HOME/packages/app-server-daemon/releases/` and runs from there, with a
  `pid-update-loop` that outlives `codex app-server daemon stop`.
  [`bot-sandbox-refresh`](../pkgs/bot-sandbox-refresh) counts both, and
  `codex-code-mode-host` under them, as Codex's own; follow their command lines
  if a release changes them. To move it, change `version` and copy each
  package's `sha256` from the GitHub release (`nix hash convert --to sri`).
  Every Codex change rebuilds Orca, which records the host bots' `codex` path.
  Check that `codex debug models` lists the new models, and run
  `nix build '.#nixosConfigurations.home.pkgs.unstable.codex.tests.daemon'`, which
  checks the version, the staged files' hashes, the daemon's start, restart and
  stop, and a client reconnecting, all with a scratch `CODEX_HOME`.

  The override stays because the shared `nixpkgs-unstable` pin has Codex 0.174.0,
  which lacks GPT-6.3 Astra. nixpkgs' own build has the daemon's package layout,
  and reached 0.180.0 in nixos-unstable at `08188e72`. Drop the override once a
  shared pin update brings a Codex at least as new as this one that passes
  [`daemon-test.nix`](../overlays/codex/daemon-test.nix) with
  `releaseHashes = false`. nixpkgs turns `daemon_auto_start` off by default, so
  set that feature in the host's and the sandbox's Codex config in the same
  change. Its binaries also load libraries from the store, and the daemon's copy
  in `$CODEX_HOME` doesn't protect those from garbage collection; this static
  build needs none.

  `codex features list` against the previous release shows which defaults changed.
  0.180 turned on `statsig_gates`, which sends the install ID, Codex version, OS
  and locale to OpenAI for rollout flags. It is off in the host's `config.toml`
  and in the sandbox's `/etc/codex/config.toml`, never as a `-c` override: the TUI
  compares those with its app-server daemon and stops at a prompt when they
  differ. 0.180 also logs each turn's diff under `$CODEX_HOME/log/tui`, with no
  setting to turn it off, so both wrappers
  ([`codex-tui-log.sh`](../pkgs/agent-sandbox/codex-tui-log.sh)) put a file where
  it wants that directory. After an update, start the TUI through the wrapper and
  check that `log/tui` is still an empty file.

  Codex has no per-model settings: `model_context_window` and
  `model_auto_compact_token_limit` apply to whatever model a session runs, and
  `model_catalog_json` replaces the account's whole model list. So
  [`codex-model-config.nix`](../pkgs/agent-sandbox/codex-model-config.nix) lists
  settings by model (GPT-6.3 Astra's 872k window, compacting at 400k), and they
  reach a session on that model three ways: the host's and the sandbox's
  `codex` wrappers ([`codex-model.sh`](../pkgs/agent-sandbox/codex-model.sh)) add
  them as `-c` overrides when the model Codex will pick names it: `-m`/`--model`,
  else `-c model=`, else the `-p`/`--profile` file `<name>.config.toml`, else
  `config.toml`'s top-level `model` (an unreadable file counts as no model). They
  leave a launch alone whose first word that isn't an option or an option's value
  is `app-server` or `mcp-server`, so the wrapper must know which options take a
  value: add any new top-level one to its list. Orca's Chat adds them to the
  thread config of a thread it opens on its record's model
  (`codex-model-settings.patch`). A session that switches model with `/model`
  or the Chat picker keeps the settings it started with. Resuming follows the
  same rules, which match Codex's: `codex resume` and `codex exec resume` run on
  the launch's model, not the one the session was recorded with (Codex only
  warns), so they get the settings exactly when that model is Astra. App-server
  `thread/resume` without a model keeps the thread's own model; Orca passes its
  record's model and the settings with it, but a chat whose record names no model
  gets no settings, on start or resume, even when its thread runs on Astra by
  default. After a Codex update,
  run a one-word `codex -m <model> exec` with
  `RUST_LOG=codex_core::session::turn=trace` and check its stderr's `post sampling
  token usage` line: Astra shows `auto_compact_scope_limit=Some(400000)` and
  `full_context_window_limit=Some(828400)`, Sol its catalog defaults. Drop all three
  once Codex can scope settings to a model.
- **OpenCode.** The `unstable` overlay takes both `pkgs.opencode` and
  `pkgs.unstable.opencode` from `nixpkgs-opencode` for the
  [media redirect fix](https://github.com/anomalyco/opencode/pull/70088).
  When `nixpkgs-unstable` reaches 2.6.7 or newer, drop the separate input and
  rewrap its cached CLI from `unstablePkgs`. Upstream's wrapper puts the libraries
  OpenCode dlopens (libstdc++, Wayland, ALSA, PulseAudio, libxcb) on
  `LD_LIBRARY_PATH`, which every shell, tool and MCP server it starts would
  inherit, and their newer glibc breaks release programs such as
  Chromium. The overlay drops that from the wrapper and writes the same path
  into the executable's `DT_RPATH`, so it fails to build when upstream changes
  that wrapper line; follow it there. After an update, check that `echo
  $LD_LIBRARY_PATH` in an OpenCode shell holds no unstable paths and that the
  TUI process still maps `libwayland-client`. Every `opencode` runs through
  `qwen-prompt.opencode`, whose wrapper turns a root `--model` (which OpenCode
  2's TUI refuses) into the config a private server reads, so build
  `checks.<system>.qwen-prompt`. Orca files OpenCode 2's sessions under its
  `opencode2` agent: `home` installs `opencode2` as another name for the same
  wrapper and routes `agentCmdOverrides.opencode2` to the sandbox's `opencode`,
  while Tohru's `hostBotCommands` names both agents so her chats run on the host.
  Then, in a sandbox, start `opencode --model <provider/model> --prompt ...`,
  check the session's model, and resume it with `opencode --session <id>`.
  For dispatched workers use `--agent opencode` in an existing workspace.
  The Nix worker default is `local-basalt/qwen4-35b-a3b-aktor-12g`.
  [Worker handoff](../pkgs/orca-ade/worker-handoff.patch) rejects the
  `opencode2` worker alias, checks the saved model before submission and
  checks the live ACP selection again at dispatch. Compare the effective
  launch, session model and first assistant provider/model when verifying
  a deployment. A requested model alone cannot establish which provider ran.
  Local ACP question cards cancel for workers so they can ask the
  coordinator through Orca. Approval cards still require their normal decision.

  Before upgrading to [OpenCode 2.7](https://github.com/anomalyco/opencode/releases/tag/v2.7.0),
  check custom agents and prompts for standalone `webfetch` calls. Move them
  to `fetch()` inside `execute` and keep URL rules under `webfetch`. Explore
  now allows `execute` by default. Leave it denied for agents restricted to
  file reads.

  Code Mode can now control other sessions through `opencode://`. Neither
  `shell` rules nor `experimental.opencode_api = false` block this path.
  The host and sandbox deny `opencode_api` by default. Keep the sandbox
  denial after its wildcard allow, which otherwise overrides Plan's denial.
  Review any agent-specific exceptions by method and path, such as
  `POST /api/session`. Requests targeting another directory also check
  `external_directory`.
- **Antigravity CLI.** [`pkgs/antigravity-cli/`](../pkgs/antigravity-cli)
  builds the `agy` release it names on `pkgs.unstable`'s derivation, with its
  self-updater off. To move it, read the version from
  `https://storage.googleapis.com/antigravity-public/antigravity-cli/latest`,
  then copy the build ID and each Linux platform's `sha512` from
  `<version>/manifest.json`. Drop the override once `nixpkgs-unstable` catches
  up. Orca reads agy's hook payloads and transcripts, so check that an agy
  session in a sandbox shows working and done in Orca's sidebar and resumes
  in a sandbox after Orca restarts.
- **Betterleaks.** [`pkgs/betterleaks-push-gate/`](../pkgs/betterleaks-push-gate)
  takes the release's `betterleaks`. The global pre-push scan
  ([git-push-gate.md](git-push-gate.md)) is a config-based hook, which needs
  Git 2.54 or newer; an older git ignores it silently. After a git, gh or
  Betterleaks update, check the hook still refuses a commit with a fake token
  and allows a clean push to a local bare remote, that `git push --no-verify`
  is refused, and that `gh`'s refused commands in `gh.sh` still match how
  `gh` pushes (`git/client.go`'s `Push` runs `git` from `PATH`) and which
  commands write through the API.
- **Pulumi CLI.** [`pkgs/pulumi-cli/`](../pkgs/pulumi-cli) installs the
  Pulumi release House in the Rain's deploy workflow pins in
  `.github/actions/pulumi`, from the same tarball and digest
  (`nix hash convert --to sri <PULUMI_SHA256>`), since the owner's
  `pulumi stack init` writes state the workflow's CLI then reads
  ([aws-deploy.md](aws-deploy.md)). Move `version` and `hash` when that
  workflow does, and check that `pulumi version` prints the new release.
- **rust-lints.** [`pkgs/rust-lints/`](../pkgs/rust-lints) builds a Dylint
  library against one nightly from the `rust-overlay` input. `nightlyDate`,
  `dylintVersion` and `clippyUtilsVersion` move together: take the newest
  `clippy_utils` release, the nightly its README names, and the Dylint release
  that supports it. Change `channel` in `lints/rust-toolchain.toml` and the
  `clippy_utils`, `dylint_*` and `dylint-driver` versions in both crates'
  manifests, refresh both lockfiles with that nightly's `cargo`, then refresh
  the crate and vendor hashes. `dylint_driver`'s build script reads
  `clippy_utils/src/sym.rs` from a Clippy checkout; the package fakes one from
  the pinned crate, so rustc API changes surface as compile errors in
  `lints/src`. Build `checks.<system>.rust-lints-library` for the library,
  `rust-lints-ui` for UI tests or `rust-lints-fixture` (the runner on a stable project, offline), then run
  `rust-lints` on a real workspace.
- **ts-lints.** [`pkgs/ts-lints/`](../pkgs/ts-lints) pins exact npm versions
  in `package.json`. Keep `typescript` on the newest 6.0 release until
  typescript-eslint's peer range and vue-tsc accept TypeScript 7, which has no
  JavaScript API. Bump the rest together, run `npm install` there, refresh
  `npmDepsHash`, and remove the local `node_modules`. `nix build '.#ts-lints.tests.unit'` runs
  the rule and runner tests. `typescript-eslint`'s `strict*` presets
  and `eslint-plugin-vue`'s `recommended-error` can gain rules in a minor
  release, so run `ts-lints` on a real Vue project afterwards and compare the
  rule counts.
- **htop.** [`pkgs/htop-vim-navigation/`](../pkgs/htop-vim-navigation) asserts
  the htop versions its patch was checked against. If a nixpkgs update trips
  it, re-check the patch next to it and add the new version.
- **mpvpaper-vk.** [`pkgs/mpvpaper-vk/`](../pkgs/mpvpaper-vk) plays the video
  wallpapers. It is nixpkgs' mpvpaper drawing through Vulkan, built against a
  private patched mpv so the system mpv stays stock, and an mpv update
  rebuilds it from source.
  [`libmpv-vulkan.patch`](../pkgs/mpvpaper-vk/libmpv-vulkan.patch) adds a
  `vulkan` libmpv render API that creates the device with mpv's own
  `mppl_create_vulkan` and hands it to the client. It also unmaps Vulkan hwdec
  frames after each render in the `gpu` renderer, which otherwise holds the
  `AVVkFrame` lock and deadlocks the decoder on loops, seeks and shutdown.
  [`mpvpaper-vulkan.patch`](../pkgs/mpvpaper-vk/mpvpaper-vulkan.patch) replaces
  mpvpaper's EGL path with libplacebo swapchains on that device and defaults
  `gpu-hwdec-interop` to `vulkan`, because libmpv otherwise loads every interop
  at startup, and the CUDA one holds about 1 GB of VRAM. Rebase the patches when
  mpv or mpvpaper moves. Then play a wallpaper and check that `hwdec-current`
  is `vulkan`, playback continues past the loop point, pause and seek work,
  SIGTERM exits promptly and `nvidia-smi` shows about 250 MiB per instance.
- **LACT and the RTX 5090 curve.** [`hosts/home/gpu-undervolt.nix`](../hosts/home/gpu-undervolt.nix)
  takes the release's `lact`, asserting at least 0.10, since 0.9 stored NVIDIA curves as
  absolute clocks, and stores the card's factory V/F curve as read on driver 615.78.08.
  After a driver, VBIOS or LACT update, follow
  [After a driver or VBIOS change](gpu-undervolt.md#after-a-driver-or-vbios-change).
  A LACT release that bumps its config `version` migrates and rewrites the config, which
  fails on the read-only `/etc/lact/config.yaml`: move `version` with it.
- **Steam GameMode.** [`hosts/home/gaming.nix`](../hosts/home/gaming.nix)
  patches Steam's 32-bit and 64-bit GameMode libraries with
  [`steam-gamemode.patch`](../hosts/home/steam-gamemode.patch). It gates automatic
  registration on a nonzero Steam game ID, prevents forked children from
  unregistering their parent, and handles disconnected D-Bus calls without
  aborting. Review the patch and its version assertion when updating GameMode;
  check Steam startup and automatic registration for native and Proton games.
  The preload uses a store-path directory selected by the loader's literal
  `${PLATFORM}` token for 32-bit/64-bit libraries; verify it inside Steam's
  pressure-vessel container, where `/run/host/lib` symlinks can resolve into
  the inner runtime instead. The automatic loader's RUNPATH must include its
  companion `libgamemode.so` directory because Steam replaces LD_LIBRARY_PATH.
  Test an actual automatic registration request for each architecture, not just
  whether `libgamemodeauto` appears in process mappings. After activation, check
  that the user daemon is running the new binary; its security-wrapper ExecStart
  path stays constant, so the unit has an explicit package restart trigger.
  The desktop daemon also carries
  [`gamemode-ioprio.patch`](../hosts/home/gamemode-ioprio.patch): unset I/O
  priority must be interpreted from CPU niceness, distinct from explicit
  best-effort priority zero. Check boost/restore across threads and preservation
  of custom priorities when updating the 1.8.2 version assertion.
- **Orca.** [`pkgs/orca-ade/`](../pkgs/orca-ade) builds one stablyai/orca
  release tag from source against Electron 45 and `pkgs.unstable`'s Node 24,
  with the exact pnpm release the tag's `packageManager` names. It builds the
  desktop app and the mobile web bundle, but not the paired browser client,
  whose packaging check `postPatch` removes from `electron-builder.config.cjs`,
  so Orca serves no page to paired browsers. The phone app draws a computer's
  pages from the bundle that computer serves: without the `mobileWeb.bundle.v1`
  capability, which Orca reports only when the bundle is packaged, it shows
  "This phone needs a newer Orca there". The bundle is built from `mobile/`, its
  own pnpm workspace, so it has its own dependency hash (`mobilePnpmDeps`), and
  `buildPhase` runs `mobile/`'s own `postinstall` script before
  `build:mobile-web`. Before moving it, `nix run .#orca-patch-report --
  <version>` applies the patches to that release in order and lists which
  apply cleanly, moved (with offset or fuzz) or fail, by hunk; it exits 1 when
  any fails. To move it, change `version`, then refresh the source
  hash, the root and `mobile/` lockfiles' pnpm dependency hashes and the cargo
  vendor hash. Set `sourceCommit` to the commit the tag points at (`git
  ls-remote https://github.com/stablyai/orca 'refs/tags/v<version>^{}'`): the
  build pins official skill installs to it and upstream reads it from a git
  checkout. Since 1.4.225 every SSH and WSL host runs orcad from a deployment
  template with prebuilt addons for each remote target, which only upstream's
  release pipeline builds, so `passthru.orcadTemplate` extracts it from the
  release's amd64 `.deb`; refresh that hash too. Keep `electron_45` and
  `nodejs_24` on the majors the release's `package.json` names in `electron` and
  `engines.node`. Nix supplies Electron's distribution and headers to the
  build. While `pkgs.unstable.electron_45` is older than 45.8.2, Orca uses
  [Electron's 45.8.2 binaries](https://releases.electronjs.org/release/v45.8.2)
  and matching headers. This release includes Chromium's
  [FileAPI fix for CVE-2026-155242](https://chromium.googlesource.com/chromium/src/+/6b3324ecd7f315b404bf5f08a662db85942cdc9c).
  The build switches back to `electron_45` automatically
  once it reaches 45.8.2. You can then remove the fallback.
  Check `libexec/orca-ade/version` in the built output after an update.
  pnpm is the `packageManager` release, which a nixpkgs pnpm
  can't stand in for: `mobile/`'s lockfile records the `addMissingPeerTypes`
  peers that nixpkgs' older pnpm 12 doesn't add, so that pnpm refuses it as
  outdated. The build fails when either `package.json` names another pnpm. On
  x86_64-linux it is pnpm's own release binary, `@pnpm/exe.linux-x64` from the
  npm registry, patched with autoPatchelf; its `hash` is the tarball's npm
  `integrity`. To move it, change `pnpmVersion`, check that the `pnpm` package
  at that version (whose sha512 `packageManager` pins) lists the same
  `@pnpm/exe.linux-x64` version in `optionalDependencies`, copy that package's
  `dist.integrity` from `https://registry.npmjs.org/@pnpm/exe.linux-x64/<version>`,
  and run `npm audit signatures` on it to check its registry signature and its
  provenance from the pnpm/pnpm tag. It verifies TLS against `SSL_CERT_FILE`
  (cacert in the fetchers), else the system store, else Mozilla roots compiled
  in. Other systems build it from `pkgs.unstable`'s `generic-rust.nix` with its
  source and cargo hashes; its `Cargo.lock` still pins `webpki-roots` 1.0.8, so
  [`pnpm-webpki-roots.patch`](../pkgs/orca-ade/pnpm-webpki-roots.patch) moves it
  to 1.0.10, as nixpkgs does for its pnpm 12. Only sqlx depends on that crate,
  for TLS to database servers, which pnpm's SQLite store never opens, so the
  release binary doesn't need it. Drop the patch once a pnpm release locks
  1.0.10 or newer, and the source build once `pkgs.unstable.pnpm_12` reaches the
  `packageManager` version. The Vulkan transcription backend also needs
  `vulkan-loader` during ELF fixup; discard Koffi's bundled musl variant on these glibc systems.
  The package build runs the sandbox launch, container indicator, theme and
  runtime tests before packaging. Tests the patches add on their own go in
  `nix-` files, so upstream can move or rewrite its own test files freely. Build
  the configured Home Manager package as well as the default package to check
  declarative settings and plugins. Maintain the data-only
  [`catppuccin/`](../pkgs/orca-ade/catppuccin) theme plugin. Its public app
  tokens and TextMate `tokenColors` cover the app, editor and Markdown; validate
  with `orca plugin validate pkgs/orca-ade/catppuccin --json` against the pinned
  release. Native `pluginAppThemeDark` and `editorThemeDark` select it, while
  the terminal keeps its built-in Catppuccin Mocha palette. Protected trust and
  approval colors remain in the narrowly scoped
  [`catppuccin-security.patch`](../pkgs/orca-ade/catppuccin-security.patch).
  Public themes cannot override private status/title colors, Monaco's individual
  widget/find colors, or force a sidebar surface over a saved Match terminal or
  Tinted preference; these now follow upstream behavior. Nix syntax's custom
  grammar patch was removed without a replacement. Rebase
  [`glass-titlebar.patch`](../pkgs/orca-ade/glass-titlebar.patch) when Orca
  changes its top-bar layout. It relies on the `windowMaterial = "translucent"`
  setting in [`features/desktop.nix`](../users/jesse/features/desktop.nix) for
  an alpha-capable window, and keeps that material on for Linux in
  `resolveWindowMaterial`, which upstream turns off unless terminals are
  translucent; confirm only the titlebar band shows compositor blur. That band
  is `--app-header-height`, 36px unless Linux tiling window mode shrinks it to
  the tab row. Since 1.4.292's tab and pane redesign (#57460), split tab groups
  get the glass only on the strips along the window's top edge (`isTopEdge`),
  and the right sidebar's panel keeps `bg-app-canvas` below its glass header.
  Since 1.4.310 a bot, project, workspace or tab can open in its own window:
  `app-window-factory.ts` gives those full windows the same
  `resolveWindowMaterial` and renderer, so they get the glass too, and companion
  windows stay opaque; check a popped-out window's titlebar as well as the main
  one's. Rebase [`claude-hooks.patch`](../pkgs/orca-ade/claude-hooks.patch): it
  keeps Orca out of the Nix-managed `~/.claude/settings.json` by writing its
  hooks to `~/.orca/agent-hooks/claude-settings.json` and passing that file with
  `--settings`. Claude account profiles, each with its own `CLAUDE_CONFIG_DIR`,
  share that file. Over SSH it writes the same file on the remote, which the
  agent sandbox's `claude` wrapper loads; the remote's orcad comes unpatched
  from the template, so it doesn't add the flag itself. Upstream Claude launches
  move often, so check every one still gets the flag, not just the build. Since
  1.4.320 a new profile installs no agent hooks until someone chooses in the
  app, and each agent has its own switch; the patch follows both, and keeps the
  flag on terminals opened while that choice is pending. Upstream's tests that
  expect `ORCA_CLAUDE_HOOK_PLUGIN_DIR` (`claude-sideload-gate`,
  `plugin-agent-hook-consent`) fail against it by design. Also rebase
  [`pending-below-main.patch`](../pkgs/orca-ade/pending-below-main.patch), which
  puts a workspace being created below its project's main worktree instead of
  above it, and
  [`approved-plugins.patch`](../pkgs/orca-ade/approved-plugins.patch), which
  treats the plugins in `approvedPlugins` as consented. Rebase
  [`bot-roles.patch`](../pkgs/orca-ade/bot-roles.patch), which adds a bot's role
  (Manager, Reviewer, Quality Assurance, Operations or Researcher), chosen in
  the bot's settings and shown in smaller, dim italics after its name on the
  Bots sidebar's cards and search results, the bot panel's header and the
  settings card. A role that doesn't fit whole is hidden, never truncated, and
  moves to the name's tooltip. Since 1.4.320 a sidebar row's name sits in
  upstream's `BotRowText`, whose hover controls fade over the row's end without
  taking width, so check a role neither appears nor hides on hover when Orca
  changes that row.
  The patch also moves `applyBotMemberUpdates` into `bot-member-capacity.ts` to
  keep `bots-params.ts` under upstream's line limit. It is saved as `role` on
  the bot in Orca's profile and in the home's `bot.json`; a missing or unknown
  role reads as none. An upstream build drops the field when it next saves the
  bot, so check the roles survive an upgrade. Rebase
  [`bot-note.patch`](../pkgs/orca-ade/bot-note.patch), which adds `orchestration
  send --type note`: information from a bot to another bot (or another of its
  own chats) that Orca delivers to that chat as a status, instead of recording
  it on an item as a bot's `--type status` is. It wants no answer, so it is
  never counted as unanswered and brings no notice back. Like a status, it is
  refused while the other bot waits on the sender's answer, and it goes only to
  a bot on this computer. It changes no schema: the message and its bot request
  are stored as `status`, so an upstream build reads them as delivered
  information. Its test, `nix-bot-note.test.ts`, also checks that a plain bot
  status is still recorded on an item; if upstream adds its own note-like type,
  drop the patch and point the rules in
  [`agent-team.md`](../users/jesse/claude/rules/agent-team.md) at it. Rebase
  [`bot-question-background-wait.patch`](../pkgs/orca-ade/bot-question-background-wait.patch):
  a chat whose turn ended cleanly while its own background tasks or subagents
  run keeps the questions it took, so the question reconciler
  (`mailbox/questions/`) doesn't tell the asker "ended its turn without
  answering" until that work ends and the agent's own wake turn, if one comes,
  ends unanswered. The asking chat's request card shows the work meanwhile and
  rereads the question every five seconds until it settles. If upstream moves
  the reconciler's party reads or chat status rows, follow them. Rebase
  [`bot-question-nudge.patch`](../pkgs/orca-ade/bot-question-nudge.patch) after
  it: when a bot's chat ends a successful turn on a question it took, with
  nothing left running and a mailbox Orca can deliver to, the reconciler first
  sends that chat one status from `orca:question-nudge` naming the question and
  how to answer it, and tells the asker only after the woken turn also ends
  unanswered, worded as such once the bot read the reminder. A cancelled, failed
  or unreadable turn is told at once. The reminder's payload names the question,
  so its banner's reply hint answers the question rather than the reminder; if
  upstream changes how `message-formatting.ts` picks the reply id, follow it.
  The reminder's thread, `question-nudge:<message id>`, records that it was
  sent, so a question is reminded at most once, across restarts too. Handoffs,
  group questions and questions passed on to another chat of the same bot are
  told as before. Rebase
  [`host-git-guard.patch`](../pkgs/orca-ade/host-git-guard.patch), which sends
  Orca's `git`, `gh` and `glab` through the [host Git
  wrapper](agent-sandbox-orca.md#orcas-own-git-on-the-host), and check that no
  new code spawns them without `resolveCommand` in `wsl-command-resolution.ts`:
  `rg -n "(spawn|execFile)(Sync)?\(\s*'(git|gh|glab)'" src --glob '!*.test*'
  --glob '!*.spec.ts' --glob '!*-ssh-shim.cjs'` should list nothing. A new Git
  option that runs a program goes in `host-git.sh` and its test. The wrapper
  runs `pkgs.unstable.git`, since it switches hooks off per event, which needs
  Git 2.56; after a Git update, compare its `events` list with githooks(5) and
  check new commands against its host list, which must only hold commands that
  need the network or the credential helpers and never read attributes, format
  commits or start help. The jail hides worktrees outside the repository, so
  also check that no newly jailed command prunes or repairs other worktrees; the
  wrapper skips `worktree prune`, `gc` and `maintenance`, and turns off
  automatic housekeeping everywhere. A new subcommand that starts gc or
  maintenance needs the same treatment. In `~/nix` the wrapper relies on Git
  listing the ref a symbolic ref leads to, not the symbolic ref, in the
  `reference-transaction` hook's `prepared` input, and on a new per-worktree ref
  namespace being added to `host-git-ref-guard.sh`; the test's redirected
  commits fail if either changes. The jail is bubblewrap, at least 0.9 for
  `--bind-fd`, so `checks.orca-host-git` runs it in the build. Native
  per-repository `orca repo set-base-ref` replaces the automatic local-default
  fallback patch: `orca.localBaseRefs` seeds `main` only for an existing local
  `/home/jesse/nix` repo with no persisted choice and an existing local branch.
  Custom choices, remote repos and other paths are untouched; a state marker
  preserves later resets to inherited defaults. New repos and stale refs use
  upstream fallback behavior rather than automatically preferring their local
  default. Rebase
  [`sandbox-display.patch`](../pkgs/orca-ade/sandbox-display.patch), which shows
  a sandbox's serving display on its tabs and agent rows and opens it through
  noVNC ([Sandbox displays](agent-sandbox-orca.md#sandbox-displays)). It records
  a chat's provider pid beside `noteAgentProcessChat`, so follow that call if
  upstream moves it, and check that the icon and **Open display** still appear
  for a sandboxed terminal and a sandboxed Native Chat after `sandbox-display
  up`, that **Open game stream** opens the sandbox's stream page, and opens it
  with the new key after `game-stream stop`, and that a sandbox without a
  display offers **Open game stream** alone. It goes last but one, since it
  edits files earlier patches add. Rebase
  [`antigravity-sandbox-chat.patch`](../pkgs/orca-ade/antigravity-sandbox-chat.patch)
  after it. Since 1.4.314 (#71397) upstream honors the Command setting for
  Antigravity, which would send model listings, version probes and sign-in
  through the sandbox override too; the patch puts back the spec's
  `ignoreAgentCommandSetting` (and its `agy acp` Settings entry), so every
  Antigravity launch starts host `agy acp` unless the patch runs it sandboxed,
  and upstream's `acp-launch-command.test.ts` override case fails against it by
  design. The patch runs a chat whose launch is marked
  sandboxed through its sandbox Command, and refuses one it can't run there (an
  API key or Agent Platform account, which use a home under Orca's profile)
  rather than start it on the host, as it does a chat whose record says
  sandboxed but whose launch no longer is. Since 1.4.295 upstream gives every
  chat its own `agy acp` and its own store slot, `<Orca
  state>/agy-sessions/<hash of the chat id>`, passed as `--gemini-dir` and
  `--app-data-dir`, so concurrent chats never share a writable store. Its slot
  preparation copies the host's agy sign-in into the slot and moves the host's
  conversations there, which would put the host login in a sandbox, so a
  sandboxed chat skips it and can't be copied: the patch passes the same slot as
  `AGENT_SANDBOX_AGY_HOME`, and the sandbox launcher checks it, copies the
  sandbox home's sign-in and settings in, links that home's `plugin_data`, `mcp`
  and `skills`, and mounts it at the same path, so Orca reads the chat's
  conversation where agy writes it. A sandboxed chat is never named by host agy,
  and its slash commands are never listed at rest, since both would open host
  agy on the chat's prompt or worktree. Host bots' chats keep the host agy, with
  upstream's slot preparation, through `hostBotCommands`. If upstream adds
  another launch path for Antigravity chats, changes the slot layout
  (`antigravity-session-store.ts`), or adds another host agy run over a chat's
  prompt or folder, follow it; check that two Antigravity chats in one project
  run at once in that project's sandbox, each with its own slot, both reopen
  with their history, and a Tohru chat runs on the host. Rebase
  [`codex-model-list.patch`](../pkgs/orca-ade/codex-model-list.patch) last but
  one: a terminal-backed native Codex chat only asks for models when Codex's
  catalog has a `listModels`, which upstream's lacks, so its picker shows only
  the release's seed. The patch adds a placeholder one: only its presence
  counts, and the listing itself is main's app-server `model/list` discovery
  (`codex-model-list-discovery.ts`, also behind the commit-message picker), run
  through the chat's own command (the sandbox's `codex` and account on `home`).
  The listing then decides which models appear, and each gets the reasoning
  efforts it advertises, keeping only ids that are safe as a `-c
  model_reasoning_effort=` value. Refresh the seed's models from `codex debug
  models` when Codex moves; if upstream adds a Codex listing of its own, drop
  the patch. Rebase
  [`codex-model-settings.patch`](../pkgs/orca-ade/codex-model-settings.patch)
  after it: `openCodexThread` puts `codexModelSettings` for the launch's model
  under the thread config of `thread/start` and `thread/resume` (see Codex
  above). If upstream opens Chat threads somewhere else, follow it. Rebase
  [`bot-group-natural-settings.patch`](../pkgs/orca-ade/bot-group-natural-settings.patch)
  after it. It adds Natural, a bot group reply mode (`replyMode.kind`
  `natural`, with the room's `naturalMaxReplies`, 1 to 32 and 4 when absent),
  to the record and RPC schemas, persistence, the desktop reply picker and
  members dialog and the phone's replies sheet, and gives each bot participation
  settings (`participationModel`, `auto` or a listed model, and
  `participationEffort`). Rooms and bots saved without these fields read as
  before; an upstream build drops them when it next saves one. To keep upstream's
  files under their line limits, the members dialog's reply controls live in
  `BotGroupReplySettings.tsx`, the Replies label in `bot-group-audience-label.ts`
  (re-exported from `bot-group-mentions.ts`), and the update and create helpers
  in `bot-participation-updates.ts` and `bot-group-reply-settings.ts`.
  Rebase
  [`bot-group-participation.patch`](../pkgs/orca-ade/bot-group-participation.patch)
  after it. It adds the participation adapter (`bot-group-participation*.ts`),
  which asks one bot's own harness, on its own account, for a decision with a
  cheap model: the bot's `participationModel`, else the cheapest its account
  lists. Every run is tool-free and keeps no session: Claude with `--tools ""`,
  `--strict-mcp-config` and `--no-session-persistence`; Codex `exec
  --ephemeral -s read-only` with the shell, web, apps, plugins, hooks, subagents, memories,
  memory import and every MCP server its `mcp list` names turned off; host Antigravity in
  print mode with a strict, deny-all `--settings`. Each runs from an empty
  temporary folder with Orca's hooks off, and the prompt carries the room as
  fenced, untrusted text and only the bot's public name and role, never its
  home's `SOUL.md`, memory or other files. Any failure, timeout, malformed answer
  or unsupported route is a `pass`. Antigravity runs only on the agy releases
  in `ANTIGRAVITY_VERIFIED_VERSIONS` (1.5.28, 1.6.2 and 1.6.3), probed with `--version` once per
  command; another release passes. A run whose stream's `init` event reports
  another `permission_mode` than `strict`, or another model than the one asked
  for, is discarded, and the answer is read from the result's
  `structured_output`, since those releases repeat it in `response`. Auto picks a
  Flash or Lite model when the account lists one; consumer agy sign-ins list
  none, so it takes Gemini 4 Hydrogen, the model agy runs its own command
  review on, at its lowest level (`gemini-4-hydrogen-low`), and never Neon,
  Carbon, Helium, an Orchestrator, Claude or a `high` or higher level. An
  explicit `participationModel` for an agy bot must be listed by the bot's
  cached `agy models`, or be a family it lists levels of. agy refuses a model
  the account lacks instead of falling back. Pi and OMP run on the host only;
  sandboxed, they always pass.
  OpenCode and OpenCode 2 have no route, on the host or in a sandbox: they
  always pass without starting anything, and the bot settings hide the
  participation model and effort of a bot whose harness has no route.
  Sandboxed Claude, Codex and Antigravity decisions pass
  `ORCA_BOT_PARTICIPATION=1` from the empty folder outside Git, which
  `agent-sandbox-exec` routes through `agent-sandbox --participation` for both
  system-default and managed `CLAUDE_CONFIG_DIR`/`CODEX_HOME` accounts in a
  minimal, seccomp-restricted ephemeral container without workspace mounts or
  `--dangerously-*` flags. For agy its home holds only the sandbox's
  `antigravity-oauth-token`: no settings, MCP servers, plugins, skills or
  conversations. `ANTIGRAVITY_SANDBOX_VERIFIED_VERSIONS` lists the releases
  checked live there, with that login and without the bypass flag, to refuse
  every file write, command and file read; add a release only after repeating
  that check;
  native host bots match `nixHostBotCommands` via canonical
  `folderWorkspaceKey(bot.folderWorkspaceId)` and run directly on the host. A
  CLI that drops or renames one of these flags fails the run, which is a `pass`,
  so after Claude, Codex or agy move, check a decision still runs.
  Rebase
  [`bot-group-natural-coordinator.patch`](../pkgs/orca-ade/bot-group-natural-coordinator.patch)
  last. In a Natural room a person's post reserves no turns up front: the
  coordinator (`bot-group-natural-*.ts`) asks each eligible local member for a
  short participation decision (`answer`, `listen` or `pass`, an interest from 0
  to 100 and `canWait`) through the participation adapter, which
  `bot-group-natural-participation.ts` gives Orca's settings, bots, the
  account environment its chats launch with, the model list cached for the
  bot's member session, secret-free outcome diagnostics (`onOutcome`) and a 12 s
  limit under the coordinator's 14 s, then lets one bot at a time speak through
  its ordinary member session and model. Bots
  the post mentions skip the bids and go first, bots a speaker mentions go
  next, then the highest bid, ties going to the bot that spoke least recently
  and then to the lowest bot id. A bot whose harness has no participation route,
  such as OpenCode, never volunteers but still answers when mentioned. After
  each visible reply it asks again only a few waiting candidates. Each post gets
  a bounded number of turns and decision calls (see the reply budget patch
  below); a newer post,
  a stop, a mode change, a removed bot or a failed session ends or skips the
  current cycle, and its late bids and replies are dropped. Paused, remote and
  stopped members never bid. The patch hooks upstream's post path
  (`bot-group-delivery.ts`), turn settlement (`bot-group-latest.ts`), request
  failures (`bot-turn-ended.ts`), the runtime's update, delete and remove-bot
  methods and a new `appendBotGroupTurn` store method. If upstream moves any of
  these, follow it, and check that the All, Mentions and single-bot modes still
  reserve every turn when the post is stored. A `/compact` post is a command,
  not a conversation: it reserves a turn for exactly the bots it names in every
  mode, starts no Natural cycle and stays out of the bids' history. A turn whose
  cut-off answer Orca continues settles only once the answer ends. Rebase
  [`bot-group-natural-participation-history.patch`](../pkgs/orca-ade/bot-group-natural-participation-history.patch)
  after it. It keeps per-bot Natural participation history in each local bot's
  own `PARTICIPATION.md` (separate from `MEMORY.md`), retaining the 50 most
  recent exchanges per room and archiving older exchanges durably before pruning
  under `participation/archive/<stable-room-id>/YYYY-MM.md` with symlink,
  ownership and path-traversal guards. It injects a compact bounded untrusted
  recent summary for that bot and room on speaker wake and participation
  decisions (never from archives, other rooms or non-Natural modes), excludes
  that block from mention scanning and nightly `MEMORY.md` tidy-up, and adds
  message/operation IDs to room history context so a bot can correlate its log
  entries to room messages without altering voting policy or enabling
  unsupported harnesses. Rebase
  [`bot-group-natural-reply-budget.patch`](../pkgs/orca-ade/bot-group-natural-reply-budget.patch)
  after it. Only visible replies spend `naturalMaxReplies`; silent
  (`NO_REPLY`), failed, timed-out and stopped turns spend a separate attempt
  budget of twice that, and a bot that went silent or failed gets no further
  turn in that cycle, so one post never wakes models in a loop. A winning bid is
  spent when its turn starts: the bot can win again only with a fresh decision
  after someone else speaks, and among bids, bots that haven't spoken in the
  cycle go before repeat speakers, then interest, urgency, recency and bot id.
  Mentions keep their precedence. The participation log's `outcomeCode` for an
  unselected volunteer names the budget that ended the cycle
  (`reply_budget_exhausted` or `attempt_budget_exhausted`). Its test,
  `nix-bot-group-natural-reply-budget.test.ts`, replays a six-member room where
  two bots had already answered and a third still wanted to. Rebase
  [`bot-group-natural-voluntary-bids.patch`](../pkgs/orca-ade/bot-group-natural-voluntary-bids.patch)
  after it. A voluntary bid needs a minimum interest that rises with the visible
  replies the post already has: 50, 60, 70, 80, 90 and 90, inclusive, for the
  first to the sixth, and 90 after that. Silent and failed turns don't raise it.
  A post that plainly asks to hear from each member (`asksEveryMember`, English
  patterns; greetings, "you guys" and "what do you all think" don't count) uses a
  flat 40, and members may still pass. The decision also carries `contribution`,
  one public sentence on what the bot would add, and `duplicate`, the model's own
  judgement against the post's visible answers so far, which the same call gets
  bounded, as `<untrusted_current_answers>`. Empty, generic, echoed and repeated
  contributions are refused at any score; the text checks refuse only near-verbatim
  repeats, so paraphrases depend on `duplicate`. A bid counts only at the reply
  count it was made at: after each visible reply the coordinator asks waiting bots
  again, a few at a time and within the same decision budget, until one passes.
  Mentions skip all of this. The room's reply cap still applies, and its default
  stays 4. The patch also ignores a member chat's cached model list when that chat
  runs on another harness than the bot, as it does after the bot's harness is
  changed: a Codex list has no Haiku, which read as
  `no_verified_inexpensive_model`. Neither log holds contribution or chat text:
  `PARTICIPATION.md` records each decision's `threshold`, `roundtable` and
  rejection `reason` (`low_score`, `empty_contribution`, `echoed_contribution` or
  `duplicate_contribution`) and each visible turn's `replyNumber`, and
  `logs/main.trace.ndjson` gets a `botGroups.naturalBid` span per decision and one
  `botGroups.naturalCycle` span per post. To list the ordinary posts that reached
  a fifth or sixth voluntary reply, leaving out roundtables, posts that asked for a
  number of replies and any post with a mention-driven reply:
  `jq -c 'select(.name == "botGroups.naturalCycle") | .attributes | select((.roundtable | not) and (.requestedReplies | not) and .bidReplyCount >= 5 and .bidReplyCount == .visibleReplyCount) | {rootMessageId, bidReplyCount, endReason}' main.trace.ndjson*`
  (the trace rotates, so also read the older files).
  An Orca build without this patch drops history exchanges that hold the new fields
  when it next rewrites `PARTICIPATION.md`. Rebase
  [`bot-group-natural-unavailable.patch`](../pkgs/orca-ade/bot-group-natural-unavailable.patch)
  after it. A member whose room session can't start a turn now neither bids nor
  gets the floor: its last turn hit a usage limit that hasn't reset (a limit
  without a reset time counts for 15 minutes), its last turn failed signed out in
  the past 10 minutes, or an earlier message still waits in its queue. This is
  read from the session's journal (`bot-group-natural-availability-read.ts`),
  whose queue pause `room: 'waits'` says Orca holds every new post until the
  reset; a session that can't be read within 3 s counts as available. A turn
  taken only as a queued card has 10 s to start (`queuedTurnGraceMs`); then the
  coordinator withdraws the card, gives the attempt back and passes the floor to
  the next accepted bid. A turn that started keeps the full three minutes. The
  member's row under the post says why, such as `Unavailable: out of usage until
  8:27 PM.`, and isn't repeated while its newest row in the room already says so.
  A person who mentions a member out of usage until a known time is told so at
  once, every time; a mentioned member that is only busy keeps the question and
  answers later without holding the floor. Automations' turns never hold the
  floor and stay queued. If upstream changes `queuedMessages.pauses()`,
  `usageLimitCut` or how a card is withdrawn, follow it: a failed read turns the
  check off silently, which `nix-bot-group-natural-availability-read.test.ts`
  catches by running it on a real journal. Rebase
  [`bot-group-natural-reply-request.patch`](../pkgs/orca-ade/bot-group-natural-reply-request.patch)
  after it. A post that mentions nobody and plainly asks for a number of replies ("2
  replies please", "can two of you say something"; English patterns in
  `bot-group-natural-reply-request.ts`) sets the number of voluntary replies: each comes
  from a different member, scores only rank who is willing, and bidding stops at the
  count, or at Max replies or the attempt and decision budgets if those come first. The
  bid prompt and the chosen member's turn both say how many replies were asked for. When
  the post only wants a check-in (a roll call, a test, "say hi"), a short line that repeats
  another's still counts, and members that chose `listen` fill seats no volunteer takes. A
  `pass` is never overridden, and a counted question keeps the duplicate checks. The
  `botGroups.naturalCycle` span has `requestedReplies` and `checkIn`, and a cycle that
  reached its count has the `budgetStop` code `requested_replies_met`.
  Counts already reported ("we had two replies"), quoted, or of anything else are ignored,
  so extend the test's list of phrases with any pattern. Rebase
  [`bot-group-natural-saved-agent.patch`](../pkgs/orca-ade/bot-group-natural-saved-agent.patch)
  after it. Since 1.4.324 a room session moves to its bot's newly saved agent at its next
  turn, even past the old agent's usage limit, so while such a move is due
  (`resolveDefaultTargetSelection`) the availability check ignores that limit. Without
  this, a Natural room would give the bot no turn to move on until the old limit reset. Rebase
  [`bot-group-chat-guidance.patch`](../pkgs/orca-ade/bot-group-chat-guidance.patch)
  after every other bot group patch. It puts the body of the
  [`group-chat`](../users/jesse/claude/skills/group-chat/SKILL.md) skill in every
  group-room turn, between the room header and the quoted history, and never in a
  bot's own chats. It is marked as quoted, and Tidy-up strips it, so memory never
  reads it as the owner's words. For the rooms in `orca.claudeFirstReplies`, keyed by
  group ID ([`features/personal.nix`](../users/jesse/features/personal.nix): Dragon
  Squad, on `sonnet` at `low`), a Natural cycle also gives the turns before a post's
  first visible reply to a second session of the chosen member: a Claude chat in the
  same bot's home, so it has that bot's instructions, soul, memory and permissions
  whatever harness the bot uses. It is started at rest on the member's first such turn,
  one per room and thread, and saved on the member as `firstReplySessionId`, its ID
  starting `bot-group-member-first-`. The member's own session, its model, conversation
  and background work are never touched. Each of the two is told what the other said, on
  history lines marked `yours`. A first reply that needs real work ends with the bot's
  own @name, which gives that bot the next turn in its own session, even with the
  reply budget spent, so its worker is started from there and reports back there. A
  worker the light session starts anyway reports to it, in the same room or thread.
  When the account's list lacks the model and effort, or the session can't start, is out
  of usage or busy, the bot's own session answers, with a warning in the log. A failed
  light reply passes to the next bidder on the light model, or for a bot a person named,
  to its own session; two failures in a row turn routing off in that room for an hour.
  The `botGroups.naturalCycle` span's `firstReplyRoute` says `routed` or why not.
  Code that looks up a member by session goes through `botGroupSeats`,
  `botGroupMemberHolds` or `botGroupRoomMembers`: check new upstream reads of
  `member.sessionId`. The bot's default harness and launch edits must keep skipping
  these sessions (`createBotDefaultTargetResolver`, `syncGroupSeats`), or a Codex bot's
  would switch to Codex on its next turn. An upstream build drops `firstReplySessionId`
  when it next saves the group, leaving those chats idle in the bots' homes.
  Rebase
  [`bot-group-natural-reply-target.patch`](../pkgs/orca-ade/bot-group-natural-reply-target.patch)
  after `bot-group-chat-guidance.patch`. A post that @mentions nobody but opens by speaking to
  a member by name, or by quoting one bot's recent words, goes straight to that member without
  bids, as an @mention does. The name rule is narrow (English patterns in
  `bot-group-natural-reply-target.ts`): a post that also invites others, only talks about the
  member, or asks for a number of replies still opens to bids. When the target can't take its
  turn, or its turn fails, the post opens to bids once. A target that stays silent or is stopped
  has answered for itself, so nobody else is asked. The `botGroups.naturalCycle` span has
  `replyTarget` (`named` or `quoted`) and `replyTargetFellBack`.
  Rebase
  [`bot-group-natural-recipient.patch`](../pkgs/orca-ade/bot-group-natural-recipient.patch)
  after `bot-group-chat-guidance.patch`. A bid also says who the post is for, in the same
  call: `recipient` (a member's name, `open` or `ambiguous`) and `confidence` (0 to 100). A bid without
  them, or with a malformed one, still counts on the rest. The coordinator only uses
  `recipient` to order bids of equal interest: the bot that says the post is for itself first,
  one that says it is for another member last, and among several that each claim it, the one
  that spoke last. The `botGroups.naturalBid` span has `recipient`
  (a bot ID, `open` or `ambiguous`) and `recipientConfidence`; `PARTICIPATION.md` has neither,
  so dropping the patch loses no history.
  Rebase
  [`bot-group-natural-rerun-filter.patch`](../pkgs/orca-ade/bot-group-natural-rerun-filter.patch)
  after `bot-group-chat-guidance.patch`. After a visible reply the coordinator asks again only
  the members whose last bid was accepted. One that chose to listen, or missed the bar, isn't
  asked as the bar rises, unless the post asks to hear from each member or for a number of
  replies.
  Rebase
  [`bot-group-natural-bid-concurrency.patch`](../pkgs/orca-ade/bot-group-natural-bid-concurrency.patch)
  after `bot-group-chat-guidance.patch`. It asks six members for bids at once instead of four, so
  nobody in a room of six waits for a slot. Drop it if the participation log starts showing
  timeouts or refused bids.
  Rebase
  [`bot-group-natural-openers.patch`](../pkgs/orca-ade/bot-group-natural-openers.patch)
  after `bot-group-natural-bid-concurrency.patch`. When an automation runs in a Natural room and its
  turn ends with a visible reply, that reply opens one cycle for the other members, with the same
  thresholds, reply cap and budgets as a person's post. Bidders and speakers see the reply as that
  bot's words, never the automation's instructions. Its author doesn't bid until another member has
  answered. A member the reply names or @mentions goes first, and then the rest bid. Answers run on
  the members' own sessions, not the first-reply ones, as nobody is waiting. A run that ends silent,
  failed or stopped opens nothing, nor does one recovered after a restart, and a person's newer post
  keeps the floor. Answers sit on the automation's post, so each stored turn has
  `answersOpenerOperationId`: without it a turn there is the run's own, and delivery refuses it once
  the run has ended. Every automation that posts in a Natural room does this, reports included. The
  `botGroups.naturalCycle` span has `opener`. Rebase
  [`bot-group-natural-opener-bar.patch`](../pkgs/orca-ade/bot-group-natural-opener-bar.patch)
  after `bot-group-natural-openers.patch`. The first voluntary reply to an opener needs an interest of
  40 and the second 50, before the random offset, instead of 50 and 60, so an opener usually gets an
  answer. Later replies use the bars of a person's post. Rebase
  [`bot-group-natural-bid-notice.patch`](../pkgs/orca-ade/bot-group-natural-bid-notice.patch)
  after `bot-group-natural-opener-bar.patch`. Under a person's unanswered post in a Natural room, the
  desktop says that the bots are deciding, that none had anything to add, or, when a bid failed or a
  member couldn't be asked, that some or all couldn't. Upstream's "No bot was asked" stays in other
  rooms and under a command that names nobody. `bots.groups.read` returns this as `bidNotices`, kept in
  memory only, so after a restart those posts have no line. The phone app shows no line. Rebase
  [`bot-group-natural-waiting-mentions.patch`](../pkgs/orca-ade/bot-group-natural-waiting-mentions.patch)
  after `bot-group-natural-bid-notice.patch`. A first reply's hand-over to the bot's own session, and a
  bot's @mention, no longer lose their queued card after the 10 s grace because the member is busy.
  They give up the floor and wait up to 15 minutes (`queuedMentionLimitMs`). The card is withdrawn, and
  the turn's row says why, when that runs out, when the member runs out of usage or is signed out, or
  when a person posts something newer. Stop takes it back as before. Bids and posts that only name a
  member still pass the floor on after the grace, and a person's own @mention still waits without a
  limit. The wait is kept in memory, so after a restart the card stays queued without a limit. A late
  answer's own @mentions wake nobody. Rebase
  [`bot-group-natural-first-refusal.patch`](../pkgs/orca-ade/bot-group-natural-first-refusal.patch)
  after `bot-group-natural-waiting-mentions.patch`. This patch and the four after it are on trial. Each
  room listed in `orca.naturalBehaviors`, by group ID, turns on `firstRefusal`, `overlap`, `deferral`
  or `transcriptLinks` for itself, and every other room bids as before. To stop one, set it to false,
  rebuild and restart Orca. They write no new fields to saved rooms or `PARTICIPATION.md`, so dropping
  a patch loses nothing. With `firstRefusal`, the member an untagged post is for gets the first turn,
  if its own bid was accepted. The first bids decide who that is: at least two other members, and two
  thirds of those with an opinion, must name it with a confidence of 50 or more. A bot's own claim
  counts only in a room of two. When it passes, can't speak or its turn comes to nothing, the standing
  bids decide, and it isn't offered again for that post. Reply targets, openers, roundtables and
  requested counts skip this. It makes no extra call. The `botGroups.naturalCycle` span has
  `inferredRecipient`, `inferredRecipientWitnesses`, `inferredRecipientOpinions`, `firstRefusal`
  (`answered`, `unanswered`, `declined` or `unavailable`) and `firstRefusalChangedSpeaker`. Rebase
  [`bot-group-natural-similarity.patch`](../pkgs/orca-ade/bot-group-natural-similarity.patch)
  after `bot-group-natural-first-refusal.patch`. It does nothing by itself: it is the word comparison
  the overlap, deferral and replay patches use, so drop those first. A point counts as already made
  only when one to three sentences in a row have all its words, in any order and inflection, and no
  negation, contrast or reversed comparison sets the two apart. A paraphrase still depends on the
  bidder's own `duplicate`. Rebase
  [`bot-group-natural-overlap.patch`](../pkgs/orca-ade/bot-group-natural-overlap.patch)
  after `bot-group-natural-similarity.patch`. With `overlap`, a pending bid whose point a visible reply
  already makes is dropped without asking its bot again. Of pending bids that look alike, only the
  strongest is asked again, and the others wait until it is settled. Roundtables and requested counts
  skip this. The cycle span has `overlapDroppedCount` and `overlapHeldCount`. Rebase
  [`bot-group-natural-deferral.patch`](../pkgs/orca-ade/bot-group-natural-deferral.patch)
  after `bot-group-natural-similarity.patch`. With `deferral`, Orca keeps in memory the point of a bid
  that got no turn, or that only missed the bar. The bot sees it again in its bid on a person's later
  post about the same thing. Also, when a visible reply comes back to the point of a bot that missed
  the bar, that bot is asked once more, at most one per post and within the usual budgets. That is the
  only extra call any of these patches makes. A point is forgotten after 15 minutes, more than two
  later posts or two reminders, once someone makes it, once its bot gets a turn or lets it go, and on
  Stop. Nothing is posted or scheduled for it. The cycle span has `heldPointCount`,
  `heldPointTurnCount`, `heldPointExpiredCount`, `heldPointAnsweredCount` and `heldPointReturned`, and
  the `botGroups.naturalBid` span has `heldPoint`. Rebase
  [`bot-group-natural-transcript-links.patch`](../pkgs/orca-ade/bot-group-natural-transcript-links.patch)
  after `bot-group-natural-waiting-mentions.patch`. With `transcriptLinks`, the recent messages a
  bidder reads also say whose message each one answered and whom it @mentioned. Rebase
  [`bot-group-natural-replay.patch`](../pkgs/orca-ade/bot-group-natural-replay.patch)
  after all of these, and drop it before any of them. It is a benchmark the app never loads. After
  changing a rule, a bar or the bidding prompt, build it with `nix build '.#orca-ade.naturalReplay'` and
  compare `natural-replay report` on labelled posts from before and after. `natural-replay collect`
  first makes real, billed bids on those posts. The report holds counts, times and post numbers, never
  room text; keep the posts and the collected bids out of the repository. Rebase
  [`worker-auto-name.patch`](../pkgs/orca-ade/worker-auto-name.patch) after
  `bot-group-natural-reply-request.patch`.
  Source Control AI tokenizes `agentCmdOverrides` without shell expansion, so
  the sandbox override `~/.orca/nix/bin/orca-sandbox-launch` failed to spawn
  with ENOENT, which Orca shows as "Claude isn't installed" under
  Couldn't auto-name. The patch expands a leading `~/` in
  `spawnSupervisedAgent` against the spawn's `HOME`, so branch naming, commit
  messages and model listings run through the sandbox launcher. It also titles
  orchestration workers (`orchestrationProvenance`) instead of renaming their
  branch and folder, which coordinators, linked tasks and landing requests
  already name: the title is the task's `Link as:` or `item N · status ·`
  title, else the naming agent's answer, else the task's first line when that
  agent fails, and it never replaces a manual label or a kept name. Try again
  repairs a worker's failed name the same way, even on a published branch. If
  upstream moves `first-work-branch-rename.ts`'s branch read or the retry's
  availability check, follow it. Rebase
  [`assistant-read-ids.patch`](../pkgs/orca-ade/assistant-read-ids.patch), the
  one patch the `tohru-assistant` app needs, copied from its
  `integrations/orca/`: `agent read --ids` says who wrote each entry, which
  request an answer belongs to and the owner's newest request
  (`newestOwnerRequest`), and `agent send --text-file` keeps a message out of
  the process list. Change it there first, then copy it here. Rebase
  [`agent-resume-wrapper.patch`](../pkgs/orca-ade/agent-resume-wrapper.patch),
  which runs the Claude, Codex, Muse and Antigravity resumes Orca starts when it
  reopens through `agentResumeWrapper` as `<wrapper> <agent> <args>`, for local
  workspaces only. `home` sets it to `agent-sandbox-resume`
  (`orca.agentResumeWrapper` in
  [`agent-sandbox.nix`](../users/jesse/agent-sandbox.nix)), which resumes in a
  sandbox the sessions a sandbox started; other hosts leave it unset. Upstream
  may add another automatic resume path besides the pane cold restore. The build
  stages jondmarien/orca-discord-presence outside the official launch bundles,
  under `share/orca-ade/plugins`. It keeps its pinned commit and declared
  `chron0.discord-presence` identity. In 1.4.268 local-folder installs preserve
  declared publishers; Git installs derive the publisher from the owner, which
  would change Discord's identity. Keep checking this compatibility on upgrades.
  The Home Manager `orca-declarative-setup` service installs the folder through
  the native CLI, including the exact returned
  consent fingerprint for only this pinned plugin and the theme. It runs at
  login, on each switch that activates a new Home Manager generation, and when
  Orca starts. The `orca-declarative-watch` service watches
  `~/.config/orca/orca-runtime.json`, which
  Orca replaces once its CLI socket listens
  (`src/main/runtime/rpc/server/runtime-rpc-lifecycle.ts`) and removes when it
  quits. It creates a pending file in the user runtime directory. The setup
  service removes that file at startup, so another start during setup leaves
  a pending file for the path unit to pick up on exit.
  Follow the runtime file if a release moves it or writes it earlier. With Orca
  stopped, or only a crashed Orca's file left, the service does nothing. While
  Orca runs it retries a failure five times over about two minutes, then fails
  until the next Orca start or switch. A repository added while Orca runs gets
  its declared base branch then too. It skips an
  already installed source, disabled plugins and development overrides. It also
  uninstalls the plugins in `retiredPlugins`
  ([`features/desktop.nix`](../users/jesse/features/desktop.nix)) that Nix
  installed into a profile, with their data: installs are copies, so dropping a
  plugin from the package alone would leave it running. Each plugin has an inert
  `nix-installation.json` naming its store folder: native same-byte installs
  otherwise retain their previous provenance, causing each run to
  reinstall a changed source path. Native updates from a local folder keep that
  pinned source rather than following a catalog. Builds and activation do not
  contact Orca or start its UI. Inspect failures with `journalctl --user -u
  orca-declarative-setup` and retry with `systemctl --user start
  orca-declarative-setup` when the runtime is running. To move the plugin,
  change `rev`, refresh its hash and review the new source's fetches, spawns and
  writes. Existing `discordPresenceSettings` merging, URL/token fallbacks and
  the generic "Working in Orca ADE" detail remain unchanged. The `postPatch` also
  edits upstream source in place: it drops the AppImage's glibc floor check and
  its downloaded Node runtime, skips the Docker build of the Wayland clipboard
  helper, which `buildPhase` compiles instead, builds the provider exec helper
  and the journal file lock with the host compiler instead of Docker, drops the
  glibc floor check on the Rust terminal host, skips generating the packaged
  Node compile cache (Electron writes none in the build sandbox, and startup
  runs without one), and makes directories it uploads over SSH writable after
  they're extracted on the remote. Each uses `--replace-fail`, so a moved line
  fails the build; find where the new release does the same thing. Packaging
  requires the `native/orca-terminal-host` crate (since 1.4.300 at the latest),
  which cargo builds from the vendored `cargoDeps`; refresh their hash with the
  source and follow `cargoRoot` if upstream moves it. Keep-awake now uses
  `globalSettings.keepComputerAwakeWhileAgentsRun` alongside other declarative
  settings, without a source default substitution. Structured sandbox Command
  overrides use `~/.orca/nix/bin/orca-sandbox-launch orca-sandbox <agent>`,
  accepted by the native literal parser; automatic resume routing is unchanged.
  The portable [`sandbox-launch.sh`](../pkgs/orca-ade/sandbox-launch.sh) strips
  the provenance marker, then preserves Darwin's first executable `sandbox-*` in
  PATH and Linux's `agent-sandbox-exec` selection, passing every remaining
  argument unchanged. Home Manager installs the local executable; the narrowly
  scoped
  [`sandbox-wrapper-deployment.patch`](../pkgs/orca-ade/sandbox-wrapper-deployment.patch)
  includes it in verified template artifacts, preserves its mode, and installs
  it into the remote user's same home-relative path before a POSIX orcad launch.
  This avoids relying on remote login PATH or Nix store paths. The template adds
  only that resource and its hash; its release runtime bytes remain unchanged.
  Test Darwin/Linux dispatch and a simulated local deployment on upgrades;
  actual SSH-host execution still needs an explicit runtime smoke test.
  Since 1.4.317 a policy upstream publishes can enroll an install in its Bun
  runtime: the app downloads a stock `orca-runtime` into the profile and runs the
  CLI, terminal daemon and backend helpers on it, without any of these patches,
  the host Git guard included. The wrapper sets upstream's kill switch,
  `ORCA_DISABLE_BUN_AOT_RUNTIME=1`, and `postPatch` removes the CLI launcher's
  branch; check that both still cover every place that runs that binary (`rg
  resolveDesktopBunAotRuntimePath src`). As of 1.4.320 that policy
  (`config/bun-aot-policy/`) enrolls every Linux install, so these two switches
  are all that keeps the patches in effect.
  The sandbox relay admits only the RPC methods listed in
  [`relay-methods.ts`](../pkgs/agent-sandbox/node/src/relay-methods.ts), so a new
  Orca command is refused in sandboxes until someone adds it. Since 1.4.321
  `orca bot chats close` can close any bot's idle side chats (`--bot`): the relay
  refuses it, and its test keeps it so, while host bots can run it.
  `telemetryOptedIn` forces only `telemetry.optedIn` when a profile loads, since
  that block also holds the install ID and cohorts. Nothing is sent either way:
  telemetry needs the PostHog key and build identity that only upstream's CI
  compiles in, and this build and the release's orcad template both leave them
  unset; check that `orcad-server.js` still reads `ORCA_POSTHOG_WRITE_KEY` as an
  unset global. Crashpad keeps its dumps local. A switch leaves the running
  Orca on the old release until it restarts, and only Jesse decides when: Tohru
  restarts it with [`orca-restart`](../pkgs/orca-restart) when he asks, never
  after an update or from an automation
  ([orca-restart.md](../users/jesse/claude/rules/orca-restart.md)). It quits
  Orca from a transient user unit, leaves the terminal daemon for the new Orca
  to reattach, relaunches with `orca-ide open` and wakes the chat agents the
  restart interrupted in paced batches. The unit has no Orca sender identity,
  so `orchestration send` refuses it (`no_active_sender_terminal`); it reports
  the outcome to the calling chat with `agent send`, and retries only with
  `--retry-request`. Orca refuses that for a bot's session in a group room, so a
  restart run from one needs `--notify-chat`. If Orca changes that command's
  flags, receipt or refusal codes, follow them in `classifyReply`.
  Then, in Orca:
  - connect a sandbox workspace over SSH and check that orcad deploys and its
    terminals open;
  - copy text from a terminal and the editor and paste it into another
    application, which goes through the Wayland clipboard helper;
  - check that a `claude` typed into an Orca terminal and one Orca launches
    both show working and done in the sidebar, with the running tool, locally
    and in a sandbox workspace over SSH;
  - on `home`, start `sandbox claude` and `sandbox codex` in a local
    workspace and a plain `codex` in another, quit Orca and stop its daemon,
    reopen it and check that both sandboxed sessions resume in new sandbox
    containers, the plain Codex resumes on the host, and an agent in a sandbox
    workspace over SSH resumes with its plain command;
  - on `home`, pick OpenCode in the new-worktree agent picker and check that
    it opens plain `opencode` in that repository's sandbox, since
    `agentCmdOverrides.opencode` relies on Orca treating a resolvable override
    as installed;
  - open a Claude chat tab (Settings → Experimental) and check that its
    `claude` process has `--settings`;
  - check the chat view, sidebars, tabs, popovers and status bar use Mocha, then
    open a file and a diff to check the Catppuccin Monaco theme;
  - run `orca-ide agent hooks status --json` and check that Claude reports
    `installed`;
  - on the phone app, open the paired computer and check that its pages load
    instead of "This phone needs a newer Orca there";
  - check that `~/.claude/settings.json` is unchanged and that a plain
    `claude` outside Orca has no Orca hooks;
  - check that Settings → Plugins lists Discord Rich Presence as Bundled and
    enabled without a consent prompt, and that Discord Presence: Show Status
    reports `connected=true` against arRPC with `detail=generic`;
  - check that Settings → Plugins no longer lists Usage Insights;
  - check that Getting started shows Enable Orca CLI as done. It only looks
    for the `orca-cli`, `orca-computer-use` and `orchestration` skills, which
    [`features/desktop.nix`](../users/jesse/features/desktop.nix) installs
    from the release's `skills/`, so a renamed or added skill leaves it undone;
  - check that Settings → Orchestration shows every detected agent covered,
    with no Review skill warning. Orca's bundled-skill plan only counts a real
    `~/.agents/skills/<skill>` folder holding exactly the release's `SKILL.md`
    (Codex reads it directly), with `~/.claude/skills` and
    `~/.gemini/config/skills` (Antigravity) linking to that folder; a link
    into the store reads as another owner's skill. So the activation copies
    each `SKILL.md` there, and the agent sandbox mounts that folder. If Orca
    moves a provider's skill folder (`skill-install-providers.ts`) or changes
    how it classifies a copy (`bundled-skill-classification.ts`,
    `bundled-skill-plan.ts`), follow it.
- **GitHub's GraphQL schema.** `checks.<system>.agent-github` validates and runs
  the broker's GraphQL queries against `@octokit/graphql-schema`, GitHub's
  published schema, with graphql-js, both at the versions in
  [`pkgs/agent-github/package-lock.json`](../pkgs/agent-github/package-lock.json).
  Only the tests download them. To move them, run `npm install --save-dev
  --save-exact` there with the new versions and remove the local `node_modules`;
  graphql-js must stay on a major the schema package's `dependencies` allow.
- **soulseek-rs.** [`pkgs/soulseek-rs/`](../pkgs/soulseek-rs) installs one
  release's static musl binary for x86_64 as `soulseek-rs-unwrapped`, behind a
  Node wrapper that seeds `config.toml` with `shared_dirs = []`, reads the
  login from `/run/secrets-agents/soulseek-{username,password}` (the password
  through `SOULSEEK_PASSWORD_CMD`, never argv) and runs `soulseek-rs daemon`
  under a watchdog that calls `daemon.stop` after two minutes with no queued
  or running download and no other client. The watchdog speaks daemon
  protocol 2 (`docs/daemon-protocol.md` upstream still shows 1), counts its own
  connection in `clients`, and lists the global options that take a value; check
  the release's `src/daemon/proto/` and `--help` for changes. The skill is the
  release's `soulseek-rs/src/SKILL.md` with
  [`skill.patch`](../pkgs/soulseek-rs/skill.patch). To move it, change `version`,
  copy the tarball's digest from the release's `.sha256` asset, refresh the
  skill's hash and rebase the patch, then build `checks.x86_64-linux.soulseek-rs`
  and run a real `soulseek-rs daemon` until the watchdog stops it.
- **Eisvogel.** [`pkgs/markdown-to-pdf/`](../pkgs/markdown-to-pdf) typesets
  with the Eisvogel LaTeX template at `v3.4.0`. Eisvogel 3.5.0 moved from the
  `sourcesanspro` TeX Live package to `sourcesans`, which nixpkgs doesn't
  package yet. Once the release's `texlive` has `sourcesans`, move `rev` to the
  newest Eisvogel tag and refresh its hash. Then run `markdown-to-pdf` on a file
  with a code block, a table and a Mermaid diagram, and check the PDF's fonts
  and layout.
- **qwen3-tts-python.** [`pkgs/qwen3-tts-python/`](../pkgs/qwen3-tts-python)
  is Tohru's high-VRAM voice interpreter: a CUDA `torch-bin` scope (with
  `libnvshmem` built for the RTX 5090 only, without tests or examples) and
  faster-qwen3-tts 0.5.4 and qwen-tts-hf as wheels, on the release's
  transformers. qwen-tts-hf's 12 Hz tokenizer subclassed `MimiModel` as
  transformers 5.15 laid it out, which later releases split into encoder and
  decoder models, so [`mimi-encoder.patch`](../pkgs/qwen3-tts-python/mimi-encoder.patch)
  vendors Mimi's encoder half in plain torch with the same parameter names,
  reading only `MimiConfig`'s fields. Its codes match 5.15's bit for bit; if a
  qwen-tts-hf release drops `MimiModel` itself, drop the patch. `sox` is packaged from its sdist
  because the 25 Hz tokenizer imports it at load. To move faster-qwen3-tts, take its
  wheel and `requires_dist` from PyPI and adjust the overrides. Then load
  `voice-tomoko` with `generate_custom_voice_streaming` and
  speaker `kuroki_tomoko`, as Tohru's worker does.
- **REA.** [`pkgs/rea/`](../pkgs/rea) installs one `rea-agents` release from
  the npm registry tarball, which bundles its dependencies with prebuilt addons
  for every platform; the package keeps the Linux x64 ones and patches them.
  The tarball leaves out the optional Frida bindings, so the package adds
  `frida` and its five dependencies from the versions and hashes in the
  tarball's `npm-shrinkwrap.json`, and Frida's prebuilt N-API addon from its
  GitHub release for the same version. REA's Ghidra bridge needs Ghidra 12.2 or
  newer and JDK 25, both from the release. The wrapper turns off the update
  notice (`NO_UPDATE_NOTIFIER`) and points REA's optional providers (tshark,
  binwalk, ILSpy, apktool, WABT, pwntools, Chromium, `prlimit`) at Nix paths.
  REA never runs `rea setup` here: [`pkgs/re-toolkit/mcp.nix`](../pkgs/re-toolkit/mcp.nix)
  registers it for Claude Code, Codex and OpenCode on the host and in the agent
  sandbox, and `features/personal.nix` installs its `reverse-engineer-anything`
  skill. `rea doctor` therefore reports the skill as unmanaged and the host as
  an unrecognized distribution; neither affects the server. To move it, change
  `version` and the tarball's `sha512`, then compare the new shrinkwrap's
  `frida`, `bindings`, `file-uri-to-path`, `minimatch`, `brace-expansion` and
  `balanced-match` entries, Frida's version, and the bundled addon directories.
  Run `rea doctor --json` (every `ghidra-*` check passes) and, over MCP,
  `open_binary` and `procedure_pseudo_code` on a small binary.
- **mcp-lazy.** [`pkgs/mcp-lazy/`](../pkgs/mcp-lazy) is a small Rust program that
  fronts every stdio MCP server Nix configures for Claude Code, Codex, OpenCode
  and Antigravity, on the host and in the agent sandbox. It answers
  `initialize`, `ping` and the tool, prompt and resource listings from a
  capture its `wrap` takes while building, and starts the real server on the
  first operation. The server then stays up until the session ends, except
  Zword, which exits when idle by itself. A new release of each server is
  captured on the next build, with the environment `wrap` also sets at runtime.
  A manifest without `results`, as Laravel Boost's, has it ask the server for the
  lists in the session instead, with one short run.
  `wrap` fails the build when a server doesn't start there or lists no tools.
  A server whose launcher can't run in the build, such as the craft apps' on the
  host, names the command behind it in `capture`. Once a server runs, mcp-lazy
  compares its lists with the capture and sends `list_changed` when they differ.
  Each list can span 128 pages and 16 MiB. A repeated cursor or a larger list
  stops discovery. A single protocol line can use 16 MiB. Startup and pipe
  queues hold up to 256 messages and 32 MiB each. Excess requests during
  startup get an error. A full output pipe queue ends the session so that a
  blocked peer cannot hold up shutdown.
  To update its crates, change `Cargo.toml` and `Cargo.lock`, then build
  `'.#mcp-lazy.tests.protocol'` and `'.#worktree-closeout.tests.closeout'`,
  which also runs it. [`bot-sandbox-refresh`](../pkgs/bot-sandbox-refresh)
  recognizes mcp-lazy and the servers behind it by their command lines, so
  follow a renamed server there.
- **pyghidra-mcp.** [`pkgs/pyghidra-mcp/`](../pkgs/pyghidra-mcp) is the
  `ghidra` MCP server for Claude Code, Codex and OpenCode on the host and in
  the agent sandbox, run over stdio by its `ghidra-mcp` launcher. It shares
  REA's Ghidra 12.2. JPype loads the JVM into the release's Python, so its
  `openjdk25` must come from the release too. Ghidra 12.2
  refuses project paths with a dot-prefixed element, so the launcher keeps
  projects in `~/ghidra-mcp`, or `/var/tmp` when the home path has one. It packages `ghidrecomp` inline. To move either,
  change `version` and refresh its hash, then rebase
  [`stdio-stdout.patch`](../pkgs/pyghidra-mcp/stdio-stdout.patch): ghidrecomp
  and Ghidra print to stdout, so in stdio mode the patch gives the MCP stream
  its own copy of stdout and points fd 1 at stderr. Check it by importing a
  binary, decompiling a function and running `gen_callgraph` over stdio, with
  nothing but JSON-RPC on stdout. LaurieWired's GhidraMCP needs the exact
  Ghidra version it was built for, which nixpkgs may not have.
- **mcp-nixos.** [`pkgs/mcp-nixos/settings.nix`](../pkgs/mcp-nixos/settings.nix)
  registers the release's `mcp-nixos` as the `nixos` MCP server on `home` and in
  its agent sandbox, so it moves with nixpkgs. It looks packages and options up
  online, and its `store` action reads files under `/nix/store`. Its
  `flake-inputs` action would run `nix flake archive`, which copies a flake's
  inputs to the store, where every sandbox can read them. A `path:` input can
  name a private file, so the server runs without `nix` on its `PATH` and that
  action reports that Nix is missing. `checks.<system>.nixos-mcp` tests this.
  After an update, look up one package and one option through it, compare the
  addresses in its `mcp_nixos/config.py` with
  [the hosts it needs](agent-egress.md#hosts-the-nixos-mcp-server-uses), and
  search its source for new uses of `subprocess`.
- **r2mcp.** [`pkgs/r2mcp/`](../pkgs/r2mcp) builds one radareorg/radare2-mcp
  tag against nixpkgs' radare2. Move it with radare2's major version, then
  check `tools/list` and an `open_file` and `list_functions` call over stdio.
- **Laravel Boost.** [`pkgs/laravel-boost-mcp/`](../pkgs/laravel-boost-mcp)
  runs the Boost installed in an [approved Laravel project](laravel-boost.md).
  Only its fallback PHP moves with nixpkgs. It relies on `artisan boost:mcp`, on Boost
  accepting protocol version 2025-06-18, and on the handshake answer copied into
  `package.nix`. After a new major version of Boost or `laravel/mcp`, compare
  those, then list the tools and call one in a trusted sandbox fixture.
- **Zword.** [`pkgs/zword/`](../pkgs/zword) installs `zword` and `zword-mcp`
  from the same x86-64 Linux [release archive](https://github.com/sai2fast/zword/releases).
  Check the release notes for store compatibility before updating the version
  and archive hash from `SHA256SUMS`. Nix registers the server for Codex, Claude
  Code, Antigravity and OpenCode 2, so skip `zword-mcp setup`. Check both
  versions and `tools/list` over stdio with `--tools compact`. The server
  imports from `~/zword/samples` and saves results in `~/zword/store` within
  each environment. Verify that the captured `initialize` response reports
  `_meta["zword/launch"].idle_shutdown_secs` as 15. Zword checks for active
  calls, background jobs and attached clients before exiting. Confirm that
  discovery alone starts no server, then import a sample and list it again
  over the same connection after the idle exit. The proxy never resends a
  call whose outcome is unknown, and resends one that Zword never read once.
- **Sculta and its sister engines.** [`pkgs/sculta-engines/`](../pkgs/sculta-engines)
  builds Sculta, Hullyeah, BoneDry, Jolteon and RootCause from source, each at
  one wrong-nebula commit, plus Sculta's Python goal planner
  (`sculta-goal-planner`, `examples/goal-planner`), which finds the engines'
  MCP binaries on its PATH. To move an engine, change its `rev`, `version` and
  source hash, then its `cargoHash`. Run upstream tests for one engine with
  `nix build '.#sculta-engines.tests.<engine>'`. BoneDry runs by crate because
  the whole workspace fails under `cargo test`. Each
  skill is the repository's `SKILL.md` (RootCause's is
  `plugin/skills/rootcause/SKILL.md`) with a local section inserted after the
  frontmatter, its old `forma` planner links pointed at the goal-planner skill
  and its repository-relative links made absolute; the build fails if the
  section is missing or a `forma` link is left. `skills/goal-planner/SKILL.md`
  is ours, from the planner's README, so compare it when the planner changes.
  The planner's wrapper gives each connection a directory that it deletes on
  exit and whose `.lock` it holds while the connection lasts. At startup it
  deletes session directories at least a week old whose lock it can take, so
  a long connection keeps its directory and folders without a `.lock` are
  left alone. Jolteon's Blender bridge caches in
  `JOLTEON_CACHE_DIR` (patched; upstream uses the working directory), which
  the wrappers set under `~/.cache/jolteon`. Jolteon builds with its
  Vulkan backend. Over stdio, list each server's
  tools, evaluate and export a small model in each, run the planner's
  two-engine poster example, and render once with `--backend gpu`.
- **venice-e2ee.** [`pkgs/venice-e2ee/`](../pkgs/venice-e2ee) pins
  `@phala/dcap-qvl`, which verifies Intel's quotes, in `package-lock.json`, and
  the enclave it accepts in [`policy.ts`](../pkgs/venice-e2ee/policy.ts). When
  Venice's provider moves to a new dstack release or VM shape, every request fails
  with "the enclave booted firmware or an OS image that is not in the policy".
  Don't copy the new values from the quote: recompute MRTD and RTMR0 to RTMR2 with
  dstack's `dstack-mr` from the public `dstack-nvidia` release image (64 vCPUs,
  2 TiB of memory, 8 GPUs and 4 NVSwitches for 0.5.15), and compare the app ID and
  key provider with NEAR AI's own
  `https://cloud-api.near.ai/v1/attestation/report`. To move dcap-qvl, change its
  version, run `npm install --package-lock-only` there and refresh `npmDepsHash`.
  After either, or when Venice changes the model's chat template or tool parser,
  run an OpenCode turn that uses a tool; frequent "the enclave deleted a tool
  call" lines in the proxy's log mean `tools.ts`'s prompt needs work.
- **Firecrawl Local and the web MCP.** [`pkgs/firecrawl-local/`](../pkgs/firecrawl-local)
  builds one `firecrawl-local` crate release. Its wrapper defaults
  `FIRECRAWL_CLOUD` to `off`, since search, blocked pages and Alexandria
  otherwise go to Firecrawl Cloud with an install ID, and points it at
  nixpkgs' Chromium for JavaScript pages. The crate has no local search, so
  [`pkgs/web-mcp/`](../pkgs/web-mcp), OpenCode's `web` MCP server, searches
  through a private SearXNG and reads pages through `firecrawl-local serve`.
  The first tool call starts both under one supervisor per user, which every
  OpenCode session shares and which stops them a few seconds after the last
  session's MCP process exits. To move the crate, change `version` and refresh
  the source and cargo hashes, then check the release's README for new cloud
  hand-offs and `FIRECRAWL_*` settings, and diff `src/cloud.rs`. After a crate
  or SearXNG update, run `web-mcp` against real pages: a search returns results
  (SearXNG's default engines change, and Google and DuckDuckGo often refuse
  scrapers, so the supervisor turns them, Brave and Startpage off and enables
  Bing and Mojeek), a scrape of a JavaScript page renders in Chromium, and the
  supervisor, its services and their Chromium exit after the last session.
  Each service runs in its own process group, which the supervisor kills
  outright five seconds after asking the services to stop, since Firecrawl
  otherwise waits out running scrapes and leaves Chromium behind. Chromium
  connects to pages directly, ignoring the egress proxy, so JavaScript scrapes
  need the direct route: in a sandbox without one, only plain HTTP scrapes and
  search, which SearXNG sends through the proxy, work.

## Background game FPS limiting

There is no background limiter since the move from j2bar to Tohru; see
[game-latency.md](game-latency.md#background-frame-limit). Preserve GameMode when updating.

## Things an update never touches

- `system.stateVersion` and `home.stateVersion` record each machine's install
  baseline, not the current release. Don't bump them during an update.
- Generated `hardware-configuration.nix` files come from the machine. Regenerate
  them there, and don't hand-edit them.

## General

- Flakes only see files Git tracks, so `git add` new files before evaluating.
- Every host evaluates without `--impure`. Keep it that way.
- The repository is public, so keep secrets out of it.
