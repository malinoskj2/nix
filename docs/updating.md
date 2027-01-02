# Updating

Most inputs follow a branch and move with `nix flake update`. A few are pinned
to an exact `rev` in `flake.nix`, or have to move together with something
else. `nix flake update` doesn't move a pin like that, and bumping it by hand
without its partners gives a build error at best and a broken desktop at worst.

This file is the reference for every update rule, except Orca's, which are in
[updating-orca.md](updating-orca.md). `CLAUDE.md` says when to read them.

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
`nixpkgs-unstable` can move it. `checks.<system>.host-home` only builds it:
a release that renames or drops the MTP draft, `--mmproj` or Q4_0 KV cache
arguments in [`pkgs/services/qwen-prompt/src/models.blood`](../pkgs/services/qwen-prompt/src/models.blood)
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
together. Hyprland 0.57 changed screencopy transforms, and hyprpicker before 0.4.8
rotates frozen content incorrectly on portrait outputs; 0.4.8 uses
ext-image-copy-capture instead. Grimblast's wrapped PATH must
use the coupled picker, including for `--freeze` region selection. See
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
restrictions. Rebase `pkgs/sandbox/agent-sandbox/aquamarine-nested.patch` against the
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
  the URL rewrite in [`gitconfig`](../pkgs/sandbox/agent-sandbox/gitconfig). The commit must exist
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

- Tohru's locker locks the screen. It authenticates through the `tohru-lock` PAM service and sets
  logind's `LockedHint`, so `wallpaper-autopause` pauses behind it.
- hypridle keeps the old timeouts: lock after 30 minutes, screens off a minute
  into a lock, suspend after 2 hours or 90 minutes into a lock, and lock before
  sleep. There is no pre-action fade and no caffeine toggle.
- Tohru is the only polkit agent (`polkit.enable` in `tohru.nix`).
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
installs the unsigned [Discord Sentiment Shield](../pkgs/cli/discord-sentiment-shield)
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
replaces its `ExecStart` with `secrets-install`
(`pkgs/services/secrets-install`), which deploys only the secrets present in the
file. After an update, build `checks.x86_64-linux.secrets-eval` to verify that
invalid secret declarations fail evaluation, and
`checks.x86_64-linux.secrets-install-parity`, which runs `secrets-install` and its
Bash predecessor on the same stores.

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
  and `mac-vm`) and `pkgs/sandbox/agent-sandbox` run [iets](https://github.com/numtide/iets)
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
  `bash pkgs/services/host-switch/real-nix-test.sh` says so, and that setting is no longer needed for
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
  [`hosts/home/nvidia.nix`](../hosts/home/nvidia.nix) takes the release's
  `production` driver, so an update of `nixpkgs` can move it. 615 hitches the
  desktop when the memory clock changes; check a new driver against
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
- **`source2viewer-cli`.** The `pins` overlay takes it from `nixpkgs-unstable`. It is
  the only package here that needs the .NET 11 SDK, and 11.0.1 fails to build in the
  release, on Hydra too. Drop the pin once
  <https://hydra.nixos.org/job/nixos/release-26.11/nixpkgs.source2viewer-cli.x86_64-linux>
  builds.
- **nvidia-vaapi-driver on `home`.** [`hosts/home/nvidia.nix`](../hosts/home/nvidia.nix)
  builds 0.0.19, newer than the release's, for Chromium's decode on the direct
  backend and AV1 streams that change resolution. Drop the override once the
  release reaches it. Orca's wrapper (`nvidiaVideoDecode` in
  [`pkgs/vendor/orca-ade/`](../pkgs/vendor/orca-ade)) adds upstream's Chrome features and
  `NVD_SINGLE_BUFFER=1`, which stays out of the session because it misleads
  per-plane importers such as mpv. A GUI that `orca open` starts cold gets them
  too: [`gui-launcher.patch`](../pkgs/vendor/orca-ade/gui-launcher.patch) has the CLI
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
  [`bot-sandbox-refresh`](../pkgs/sandbox/bot-sandbox-refresh) counts both, and
  `codex-code-mode-host` under them, as Codex's own; follow their command lines
  if a release changes them. To move it, change `version` and copy each
  package's `sha256` from the GitHub release (`nix hash convert --to sri`).
  Every Codex change rebuilds Orca, which records the host bots' `codex` path.
  Check that `codex debug models` lists the new models, and run
  `nix build '.#nixosConfigurations.home.pkgs.unstable.codex.tests.daemon'`, which
  checks the version, the staged files' hashes, the daemon's start, restart and
  stop, and a client reconnecting, all with a scratch `CODEX_HOME`.

  nixpkgs' own build, at the same 0.180.0 in the locked `nixpkgs-unstable`, has the
  daemon's package layout too. Drop the override once a build at least as new as this
  one passes
  [`daemon-test.nix`](../overlays/codex/daemon-test.nix) with
  `releaseHashes = false`. nixpkgs turns `daemon_auto_start` off by default, so
  set that feature in the host's and the sandbox's Codex config in the same
  change. Its binaries also load libraries from the store, and the daemon's copy
  in `$CODEX_HOME` doesn't protect those from garbage collection; this static
  build needs none.

  `codex features list` against the previous release shows which defaults changed.
  0.180 turned on `statsig_gates`, which sends the install ID, Codex version, OS
  and locale to OpenAI for rollout flags.
  [`codex-telemetry-off.nix`](../pkgs/sandbox/agent-sandbox/codex-telemetry-off.nix) turns
  it off with analytics, feedback uploads and the OpenTelemetry exporters. Both
  `~/.codex/config.toml` files and `/etc/codex/config.toml` on the host and in the
  sandbox take their values from it, never a `-c` override: the TUI
  compares those with its app-server daemon and stops at a prompt when they
  differ. After an update, look for new reporting settings in Codex's
  `codex-rs/core/config.schema.json`, and run `codex exec --strict-config` with a
  scratch `CODEX_HOME` holding the file to check that each key is still accepted.
  0.180 also logs each turn's diff under `$CODEX_HOME/log/tui`, with no
  setting to turn it off, so both wrappers
  ([`codex-tui-log.sh`](../pkgs/sandbox/agent-sandbox/codex-tui-log.sh)) put a file where
  it wants that directory. After an update, start the TUI through the wrapper and
  check that `log/tui` is still an empty file.

  Codex has no per-model settings: `model_context_window` and
  `model_auto_compact_token_limit` apply to whatever model a session runs, and
  `model_catalog_json` replaces the account's whole model list. So
  [`codex-model-config.nix`](../pkgs/sandbox/agent-sandbox/codex-model-config.nix) lists
  settings by model (GPT-6.3 Astra's 872k window, compacting at 400k), and they
  reach a session on that model three ways: the host's and the sandbox's
  `codex` wrappers ([`codex-model-overrides`](../pkgs/cli/codex-model-overrides)) add
  them as `-c` overrides when the model Codex will pick names it: `-m`/`--model`,
  else `-c model=`, else the `-p`/`--profile` file `<name>.config.toml`, else
  `config.toml`'s top-level `model` (an unreadable file counts as no model). They
  leave a launch alone whose first word that isn't an option or an option's value
  is `app-server` or `mcp-server`, so the wrapper must know which options take a
  value: add any new top-level one to `TAKES_VALUE` in its `src/launch.blood`. Orca's Chat adds them to the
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
  `pkgs.unstable.opencode` from `nixpkgs-unstable` and rewraps its cached CLI.
  The wrapper turns off the free hosted models, which send prompts to opencode.ai,
  and the model catalog download, so a Venice model we don't declare appears only
  once an OpenCode release bundles it. The title agent's model names one that
  doesn't exist, so OpenCode titles a chat with the chat's own model. After an
  update, check that a Venice chat's title request still names that model.
  2.6.7 has the [media redirect fix](https://github.com/anomalyco/opencode/pull/70088). Upstream's wrapper puts the libraries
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
  `checks.<system>.qwen-prompt-launchers`. Orca files OpenCode 2's sessions under its
  `opencode2` agent: `home` installs `opencode2` as another name for the same
  wrapper and routes `agentCmdOverrides.opencode2` to the sandbox's `opencode`,
  while Tohru's `hostBotCommands` names both agents so her chats run on the host.
  Then, in a sandbox, start `opencode --model <provider/model> --prompt ...`,
  check the session's model, and resume it with `opencode --session <id>`.
  For dispatched workers use `--agent opencode` in an existing workspace.
  The Nix worker default is `local-basalt/qwen4-35b-a3b-aktor-12g`.
  [Worker handoff](../pkgs/vendor/orca-ade/worker-handoff.patch) rejects the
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
- **Antigravity CLI.** [`pkgs/vendor/antigravity-cli/`](../pkgs/vendor/antigravity-cli)
  builds the `agy` release it names on `pkgs.unstable`'s derivation, with its
  self-updater off. To move it, read the version from
  `https://storage.googleapis.com/antigravity-public/antigravity-cli/latest`,
  then copy the build ID and each Linux platform's `sha512` from
  `<version>/manifest.json`. Drop the override once `nixpkgs-unstable` catches
  up. Orca reads agy's hook payloads and transcripts, so check that an agy
  session in a sandbox shows working and done in Orca's sidebar and resumes
  in a sandbox after Orca restarts. Orca's Natural rooms use agy only on
  releases it lists, so check and add the new one as
  [`bot-group-participation.patch`](updating-orca.md#bot-group-participationpatch) says.
- **Grok Build.** The host and the sandbox take `grok` from
  `nixpkgs-unstable`, with its self-updater off, so it moves with that input.
  Each release can add a setting that sends data or shares state. Compare the new
  release's `~/.grok/docs/user-guide` with
  [`grok-policy.nix`](../pkgs/sandbox/agent-sandbox/grok-policy.nix), then build
  `'.#agent-sandbox.grokConfigTests'` and `'.#agent-sandbox.grokLoginTests'`. The
  first checks that Grok still applies the policy, the second that a sandbox's copy
  of the login never renews. Check that a Grok session in a sandbox shows working
  and done in Orca's sidebar and resumes in a sandbox after Orca restarts.
- **Blood.** [`pkgs/vendor/blood/`](../pkgs/vendor/blood) installs the official x86_64
  or arm64 Linux release that `source.json` names, with its precompiled `std`, and
  points it at Clang with LLD. Releases come almost daily and break code, so move it only when
  a project needs to: `pkgs/vendor/blood/update.sh [VERSION]` takes both digests from
  the release's `SHA256SUMS.txt`, checks both archives against them, hashes Blood's own
  packages at that tag, then builds the package and
  `checks.x86_64-linux.blood`, which builds, tests and runs a program offline in
  the Nix sandbox. The same checks exist for `aarch64-linux` and need an arm64
  machine. Then build `checks.x86_64-linux.blood-kit` and each Blood tool's
  tests ([command-line-tools.md](command-line-tools.md)). Blood's own packages lock
  to the compiler's version, so run `blood pkg update` in projects that use them, which
  includes [`pkgs/`](../pkgs) here (`package.lock`).
  The wrapper sets
  `BLOOD_TOOLCHAIN_AUTO=0`, so a project that pins another version gets an error
  rather than a download.
- **Betterleaks.** [`pkgs/cli/betterleaks-push-gate/`](../pkgs/cli/betterleaks-push-gate)
  takes the release's `betterleaks`. The global pre-push scan
  ([git-push-gate.md](git-push-gate.md)) is a config-based hook, which needs
  Git 2.54 or newer; an older git ignores it silently. After a git, gh or
  Betterleaks update, check the hook still refuses a commit with a fake token
  and allows a clean push to a local bare remote, that `git push --no-verify`
  is refused, and that `gh`'s refused commands in `gh.sh` still match how
  `gh` pushes (`git/client.go`'s `Push` runs `git` from `PATH`) and which
  commands write through the API.
- **Pulumi CLI.** [`pkgs/vendor/pulumi-cli/`](../pkgs/vendor/pulumi-cli) installs the
  Pulumi release House in the Rain's deploy workflow pins in
  `.github/actions/pulumi`, from the same tarball and digest
  (`nix hash convert --to sri <PULUMI_SHA256>`), since the owner's
  `pulumi stack init` writes state the workflow's CLI then reads
  ([aws-deploy.md](aws-deploy.md)). Move `version` and `hash` when that
  workflow does, and check that `pulumi version` prints the new release.
- **rust-lints.** [`pkgs/cli/rust-lints/`](../pkgs/cli/rust-lints) builds a Dylint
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
- **ts-lints.** [`pkgs/cli/ts-lints/`](../pkgs/cli/ts-lints) pins exact npm versions
  in `package.json`. Keep `typescript` on the newest 6.0 release until
  typescript-eslint's peer range and vue-tsc accept TypeScript 7, which has no
  JavaScript API. Bump the rest together, run `npm install` there, refresh
  `npmDepsHash`, and remove the local `node_modules`. `nix build '.#ts-lints.tests.unit'` runs
  the rule and runner tests. `typescript-eslint`'s `strict*` presets
  and `eslint-plugin-vue`'s `recommended-error` can gain rules in a minor
  release, so run `ts-lints` on a real Vue project afterwards and compare the
  rule counts.
- **htop.** [`pkgs/vendor/htop-vim-navigation/`](../pkgs/vendor/htop-vim-navigation) asserts
  the htop versions its patch was checked against. If a nixpkgs update trips
  it, re-check the patch next to it and add the new version.
- **mpvpaper-vk.** [`pkgs/vendor/mpvpaper-vk/`](../pkgs/vendor/mpvpaper-vk) plays the video
  wallpapers. It is nixpkgs' mpvpaper drawing through Vulkan, built against a
  private patched mpv so the system mpv stays stock, and an mpv update
  rebuilds it from source.
  [`libmpv-vulkan.patch`](../pkgs/vendor/mpvpaper-vk/libmpv-vulkan.patch) adds a
  `vulkan` libmpv render API that creates the device with mpv's own
  `mppl_create_vulkan` and hands it to the client. It also unmaps Vulkan hwdec
  frames after each render in the `gpu` renderer, which otherwise holds the
  `AVVkFrame` lock and deadlocks the decoder on loops, seeks and shutdown.
  [`mpvpaper-vulkan.patch`](../pkgs/vendor/mpvpaper-vk/mpvpaper-vulkan.patch) replaces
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
- **Orca.** [`pkgs/vendor/orca-ade/`](../pkgs/vendor/orca-ade) builds one stablyai/orca release from source with
  our patches. [updating-orca.md](updating-orca.md) says how to move it and what each patch needs.
- **Game stream capture.** [`pkgs/sandbox/game-stream/`](../pkgs/sandbox/game-stream) patches wf-recorder with
  [`wf-recorder.patch`](../pkgs/sandbox/game-stream/wf-recorder.patch): `--no-cursor` leaves out the pointer,
  which the page draws, and a whole output is captured as such, since upstream's region of it in
  logical pixels loses edges at fractional scales. `wl-still` and `wl-input-bridge` read the screen
  and the pointer through `ext-image-copy-capture-v1`, whose protocol files come from
  `wayland-protocols` and wlroots. Hyprland 0.57 answers every capture of the pointer's picture with
  `failed`, so its pointer stays in the video; once it sends one, `cursor` in `server.ts` can cover
  it too. After a sway, wlroots, wf-recorder or wl-clipboard update, open a stream page and check
  that the pointer moves and changes shape, a still page of text turns exact, a window at 150%
  scale shows its right and bottom edges, and text copies both ways with **Clipboard** on.
- **GitHub's GraphQL schema.** `checks.<system>.agent-github` validates and runs
  the broker's GraphQL queries against `@octokit/graphql-schema`, GitHub's
  published schema, with graphql-js, both at the versions in
  [`pkgs/services/agent-github/package-lock.json`](../pkgs/services/agent-github/package-lock.json).
  Only the tests download them. To move them, run `npm install --save-dev
  --save-exact` there with the new versions and remove the local `node_modules`;
  graphql-js must stay on a major the schema package's `dependencies` allow.
- **soulseek-rs.** [`pkgs/vendor/soulseek-rs/`](../pkgs/vendor/soulseek-rs) installs one
  release's static musl binary for x86_64 as `soulseek-rs-unwrapped`, behind a
  Blood wrapper (`src/`) that seeds `config.toml` with `shared_dirs = []`, reads the
  login from `/run/secrets-agents/soulseek-{username,password}` (the password
  through `SOULSEEK_PASSWORD_CMD`, never argv) and runs `soulseek-rs daemon`
  under a watchdog that calls `daemon.stop` after two minutes with no queued
  or running download and no other client. The watchdog speaks daemon
  protocol 2 (`docs/daemon-protocol.md` upstream still shows 1), counts its own
  connection in `clients`, and lists the global options that take a value; check
  the release's `src/daemon/proto/` and `--help` for changes. The skill is the
  release's `soulseek-rs/src/SKILL.md` with
  [`skill.patch`](../pkgs/vendor/soulseek-rs/skill.patch). To move it, change `version`,
  copy the tarball's digest from the release's `.sha256` asset, refresh the
  skill's hash and rebase the patch, then build `checks.x86_64-linux.soulseek-rs`
  and run a real `soulseek-rs daemon` until the watchdog stops it.
- **Eisvogel.** [`pkgs/cli/markdown-to-pdf/`](../pkgs/cli/markdown-to-pdf) typesets
  with the Eisvogel LaTeX template at `v3.4.0`. Eisvogel 3.5.0 moved from the
  `sourcesanspro` TeX Live package to `sourcesans`, which nixpkgs doesn't
  package yet. Once the release's `texlive` has `sourcesans`, move `rev` to the
  newest Eisvogel tag and refresh its hash. Then run `markdown-to-pdf` on a file
  with a code block, a table and a Mermaid diagram, and check the PDF's fonts
  and layout.
- **qwen3-tts-python.** [`pkgs/vendor/qwen3-tts-python/`](../pkgs/vendor/qwen3-tts-python)
  is Tohru's high-VRAM voice interpreter: a CUDA `torch-bin` scope (with
  `libnvshmem` built for the RTX 5090 only, without tests or examples) and
  faster-qwen3-tts 0.5.4 and qwen-tts-hf as wheels, on the release's
  transformers. qwen-tts-hf's 12 Hz tokenizer subclassed `MimiModel` as
  transformers 5.15 laid it out, which later releases split into encoder and
  decoder models, so [`mimi-encoder.patch`](../pkgs/vendor/qwen3-tts-python/mimi-encoder.patch)
  vendors Mimi's encoder half in plain torch with the same parameter names,
  reading only `MimiConfig`'s fields. Its codes match 5.15's bit for bit; if a
  qwen-tts-hf release drops `MimiModel` itself, drop the patch. `sox` is packaged from its sdist
  because the 25 Hz tokenizer imports it at load. To move faster-qwen3-tts, take its
  wheel and `requires_dist` from PyPI and adjust the overrides. Then load
  `voice-tomoko` with `generate_custom_voice_streaming` and
  speaker `kuroki_tomoko`, as Tohru's worker does.
- **REA.** [`pkgs/mcp/rea/`](../pkgs/mcp/rea) installs one `rea-agents` release from
  the npm registry tarball, which bundles its dependencies with prebuilt addons
  for every platform; the package keeps the Linux x64 ones and patches them.
  The tarball leaves out the optional Frida bindings, so the package adds
  `frida` and its five dependencies from the versions and hashes in the
  tarball's `npm-shrinkwrap.json`, and Frida's prebuilt N-API addon from its
  GitHub release for the same version. REA's Ghidra bridge needs Ghidra 12.2 or
  newer and JDK 25, both from the release. The wrapper turns off the update
  notice (`NO_UPDATE_NOTIFIER`) and points REA's optional providers (tshark,
  binwalk, ILSpy, apktool, WABT, pwntools, Chromium, `prlimit`) at Nix paths.
  REA never runs `rea setup` here: [`pkgs/vendor/re-toolkit/mcp.nix`](../pkgs/vendor/re-toolkit/mcp.nix)
  registers it for Claude Code, Codex and OpenCode on the host and in the agent
  sandbox, and `features/personal.nix` installs its `reverse-engineer-anything`
  skill. `rea doctor` therefore reports the skill as unmanaged and the host as
  an unrecognized distribution; neither affects the server. To move it, change
  `version` and the tarball's `sha512`, then compare the new shrinkwrap's
  `frida`, `bindings`, `file-uri-to-path`, `minimatch`, `brace-expansion` and
  `balanced-match` entries, Frida's version, and the bundled addon directories.
  Run `rea doctor --json` (every `ghidra-*` check passes) and, over MCP,
  `open_binary` and `procedure_pseudo_code` on a small binary.
- **mcp-lazy.** [`pkgs/mcp/mcp-lazy/`](../pkgs/mcp/mcp-lazy) is a small Rust program that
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
  which also runs it. [`bot-sandbox-refresh`](../pkgs/sandbox/bot-sandbox-refresh)
  recognizes mcp-lazy and the servers behind it by their command lines, so
  follow a renamed server there.
- **pyghidra-mcp.** [`pkgs/mcp/pyghidra-mcp/`](../pkgs/mcp/pyghidra-mcp) is the
  `ghidra` MCP server for Claude Code, Codex and OpenCode on the host and in
  the agent sandbox, run over stdio by its `ghidra-mcp` launcher. It shares
  REA's Ghidra 12.2. JPype loads the JVM into the release's Python, so its
  `openjdk25` must come from the release too. Ghidra 12.2
  refuses project paths with a dot-prefixed element, so the launcher keeps
  projects in `~/ghidra-mcp`, or `/var/tmp` when the home path has one. It packages `ghidrecomp` inline. To move either,
  change `version` and refresh its hash, then rebase
  [`stdio-stdout.patch`](../pkgs/mcp/pyghidra-mcp/stdio-stdout.patch): ghidrecomp
  and Ghidra print to stdout, so in stdio mode the patch gives the MCP stream
  its own copy of stdout and points fd 1 at stderr. Check it by importing a
  binary, decompiling a function and running `gen_callgraph` over stdio, with
  nothing but JSON-RPC on stdout. LaurieWired's GhidraMCP needs the exact
  Ghidra version it was built for, which nixpkgs may not have.
- **mcp-nixos.** [`pkgs/mcp/mcp-nixos/settings.nix`](../pkgs/mcp/mcp-nixos/settings.nix)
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
- **gflow-cli.** [`pkgs/mcp/gflow-cli/`](../pkgs/mcp/gflow-cli) builds one PyPI sdist of
  the Google Flow command line, the `gflow` MCP server on `home` and in its agent
  sandboxes. Its wrapper turns off usage uploads (`GFLOW_CLI_TELEMETRY`) and the daily PyPI check
  (`GFLOW_CLI_UPDATE_CHECK`), ignores a `.env` in the working directory, and
  drives nixpkgs' Google Chrome. It uses its own browser profile in
  `~/.local/share/gflow-cli`, which `gflow auth login --browser chrome` signs in.
  gflow accepts only one Playwright minor, so the package takes that wheel from
  PyPI with nixpkgs' Node. To move it, change `version` and the hash, then take
  the Playwright version and wheel URL from the sdist's `uv.lock` and compare its
  `dependencies`. Leave out the `patchright` extra, a patched browser driver.
  Rebase [`compact-mcp.patch`](../pkgs/mcp/gflow-cli/compact-mcp.patch), which
  shortens the server's instructions and adds `GFLOW_MCP_TOOLS`, the list of
  tools Antigravity and OpenCode get. The capture fails if one of them is renamed.
  Rebase [`foreign-chrome-lock.patch`](../pkgs/mcp/gflow-cli/foreign-chrome-lock.patch)
  too. The agent sandboxes share that directory with `home`, and a sandbox that
  exits with Chrome open leaves a `SingletonLock` naming another host, which
  Chrome refuses to open. The patch removes it once gflow holds the profile's lease.
  Before landing, search the source for new hosts, `subprocess` calls and
  `GFLOW_CLI_*` settings that send data, and build `'.#gflow-cli.tests.settings'`
  and `'.#gflow-cli.tests.lease'`.
- **r2mcp.** [`pkgs/mcp/r2mcp/`](../pkgs/mcp/r2mcp) builds one radareorg/radare2-mcp
  tag against nixpkgs' radare2. Move it with radare2's major version, then
  check `tools/list` and an `open_file` and `list_functions` call over stdio.
- **Laravel Boost.** [`pkgs/mcp/laravel-boost-mcp/`](../pkgs/mcp/laravel-boost-mcp)
  runs the Boost installed in an [approved Laravel project](laravel-boost.md).
  Only its fallback PHP moves with nixpkgs. It relies on `artisan boost:mcp`, on Boost
  accepting protocol version 2025-06-18, and on the handshake answer copied into
  `package.nix`. After a new major version of Boost or `laravel/mcp`, compare
  those, then list the tools and call one in a trusted sandbox fixture.
- **Zword.** [`pkgs/mcp/zword/`](../pkgs/mcp/zword) installs `zword` and `zword-mcp`
  from the same x86-64 Linux [release archive](https://github.com/sai2fast/zword/releases).
  Check the release notes for store compatibility before updating the version
  and archive hash from `SHA256SUMS`. Nix registers the server for Codex, Claude
  Code, Antigravity, OpenCode 2 and Grok, so skip `zword-mcp setup`. Check both
  versions and `tools/list` over stdio with `--tools compact`. The server
  imports from `~/zword/samples` and saves results in `~/zword/store` within
  each environment. Verify that the captured `initialize` response reports
  `_meta["zword/launch"].idle_shutdown_secs` as 15. Zword checks for active
  calls, background jobs and attached clients before exiting. Confirm that
  discovery alone starts no server, then import a sample and list it again
  over the same connection after the idle exit. The proxy never resends a
  call whose outcome is unknown, and resends one that Zword never read once.
- **Sculta and its sister engines.** [`pkgs/mcp/sculta-engines/`](../pkgs/mcp/sculta-engines)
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
- **venice-e2ee.** [`pkgs/services/venice-e2ee/`](../pkgs/services/venice-e2ee) pins
  `@phala/dcap-qvl`, which verifies Intel's quotes, in `package-lock.json`, and
  the enclave it accepts in [`policy.ts`](../pkgs/services/venice-e2ee/policy.ts). When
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
- **Firecrawl Local and the web MCP.** [`pkgs/vendor/firecrawl-local/`](../pkgs/vendor/firecrawl-local)
  builds one `firecrawl-local` crate release. Its wrapper defaults
  `FIRECRAWL_CLOUD` to `off`, since search, blocked pages and Alexandria
  otherwise go to Firecrawl Cloud with an install ID, and points it at
  nixpkgs' Chromium for JavaScript pages. The crate has no local search, so
  [`pkgs/mcp/web-mcp/`](../pkgs/mcp/web-mcp), OpenCode's `web` MCP server, searches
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
  [`pkgs/cli/reddit-read/`](../pkgs/cli/reddit-read) also starts `firecrawl-local serve`
  for one call when Reddit refuses its direct request, and reads `rawHtml` from
  `/v2/scrape`; run its `read` test after an update.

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
