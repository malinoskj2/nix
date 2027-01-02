# CLAUDE.md

## Repository overview

This flake builds four NixOS hosts:

- `home`: primary desktop, with Hyprland, NVIDIA and Home Manager.
- `mac-vm`: aarch64 VMware Fusion guest on the work Mac, with Home Manager, the
  work agent sandbox and `home`'s Hyprland and Tohru desktop without Tohru's voice.
- `pi`: aarch64 server with its own `pi` user and no Home Manager.
- `media`: media server with Docker and NVIDIA transcoding.

### Flake

The flake uses flake-parts. `flake.nix` holds the inputs, the host list and
the exported package list, and imports the single-concern modules in `flake/`:

- `nixpkgs.nix`: each platform's nixpkgs arguments (unfree and the overlay
  list), used by both the hosts and `perSystem` pkgs, and the exported
  overlays.
- `hosts.nix`: `mkHost.nixos`, which builds a NixOS host with the Linux nixpkgs
  arguments and the configuration revision.
- `checks.nix`: `host-<name>` for each host on the system `nixosHosts` in
  `flake.nix` declares for it (listing a system's checks never evaluates a
  host, and the check fails if the host builds for another system; `host-checks.nix`
  refuses a host missing from `nixosHosts` and a host check whose name another
  check also takes), `devshell`,
  and the Unreal sandbox test on x86_64. Host closures build the packages they use.
  Evaluation fails if a package in `pkgs/` is missing from `flake.nix`'s `exportedPackages`.
  GitHub builds only `hosted-checks`: every check but the hosts and those in `notHosted`. A new
  check that pulls in the sandbox image or needs more than a hosted runner has goes in
  `notHosted`, with the reason.
- `formatting.nix`: treefmt-nix.
- `devshell.nix`: treefmt, nh, nixd, nvd and the formatters.

### Hosts

Each NixOS host's entry is `hosts/<name>/configuration.nix`: an import list
plus host facts. Shared modules are imported explicitly by relative path from
`hosts/common/`:

- `global.nix`: what every NixOS host shares: flakes, git, vim, and a default
  timezone that pi overrides.
- `home-manager.nix`: Home Manager settings for the NixOS hosts.
- `users/jesse/default.nix`: jesse's account and SSH key, with the groups that
  exist on the host (docker, networkmanager).
- `users/jesse/interactive.nix`: for machines jesse sits at. It adds hardware
  and journal groups, imports Home Manager, and uses
  `users/jesse/profiles/<hostName>.nix` as his profile.
- `optional/`: one concern per file: `agent-broker` (broker secrets and
  services, on top of `secret-store`), `agent-github` (the bots' GitHub Apps,
  `docs/agent-github.md`), `docker`, `fail2ban`, `fonts`, `grok` (Grok Build's
  settings in `/etc/grok`), `gvisor`, `hyprland`,
  `iets` (numtide/iets classic mode in front of Nix 2.36),
  `memory-notifications`, `nh`, `openssh-hardening`, `pipewire`, `server-tools`,
  `secret-store` (the host's sops-nix secrets, `docs/secrets.md`),
  `sysctl-hardening`, `systemd-boot`, `workstation`.

Host-only policy, such as media's sudo and `mutableUsers`, stays in the host.

`media`'s containers aren't in this repository. The private media-stack
repository deploys them as a Docker Compose project over Docker's SSH
transport. `hosts/media/containers.nix` only gives them the Docker settings,
the `media` user they run as and the open ports.

### Home Manager

The Home Manager hosts (`home` and `mac-vm`) each have a profile at
`users/jesse/profiles/<name>.nix`. It declares that host's `home.stateVersion`
and imports `users/jesse/global/` (palette, session and the core program
modules) plus opt-in `users/jesse/features/`: `admin`, `cli`, `desktop`, `dev`,
`native`, `personal` and `rust`. `personal` holds what only jesse's own machine
(`home`) gets, never the work VM: the Discord bridge and sentiment
shield, Antigravity, Grok, Unreal MCP, 3D, research, reverse-engineering and
Soulseek tools. Only the `home` profile adds `features/rust/mold.nix` (mold
linker). Single programs are flat modules at `users/jesse/<program>.nix` or
`users/jesse/<program>/`, imported by `global/`, a feature or a profile.
Identity comes from the NixOS account. `users/jesse/hyprland-desktop/` is the
Hyprland and Tohru desktop, with hypridle and the video wallpapers (Tohru locks the screen and is the polkit agent), imported by the `home` profile, which
sets its outputs in `desktop.monitors`.

### Packages, overlays and patches

Each `pkgs/<group>/<name>/package.nix` is a local package. `pkgs/default.nix` picks up
directories containing `package.nix` in every group, and the `additions` overlay exposes them
as `pkgs.<name>`, without the group. A name can be in only one group. A new package also goes in
the `exportedPackages` list in `flake.nix`.

A new package goes in the first group that fits:

1. `sandbox/`: the agent sandbox and what runs, restarts or streams it.
2. `mcp/`: anything whose main use is an MCP server, ours or packaged, and the shared
   `agent-mcp-clients.nix`, which renders server settings for each agent.
3. `vendor/`: other people's software that we package, patch or bundle.
4. `services/`: our brokers, daemons and local servers, with the tools that drive them
   (`nix-land` sits beside `host-switch`, `qwen-prompt` beside `model-supervisor`).
5. `cli/`: everything else we write, mostly command-line tools.

Keep one project in one group, and don't nest groups. A file that several packages share lives
with the package that owns it.

`pkgs/default.nix`'s `callPackage` supplies claude-code, codex and grok-build from `pkgs.unstable`; `pkgs.opencode` is
`pkgs.unstable.opencode`, OpenCode 2, everywhere. Install
local packages by name. Linux-only packages set `meta.platforms`. `git-open-branch` installs the
`git-open` command.

`overlays/default.nix` holds `additions`, `unstable` and `pins`. `unstable` is
`pkgs.unstable`, with claude-code given the release's `alsa-lib`. `pins` takes Firefox, Hyprland, hyprpicker and
the Hyprland portal from exact nixpkgs revisions. The `tohru` input supplies the
desktop shell and its compositor plugin, built against the host Hyprland package. The `apple-fonts` input's overlay adds `pkgs.sf-pro`,
`sf-compact`, `sf-mono` and `ny`.

Patches sit next to what applies them: a `pkgs/` package keeps its patch in its
own directory, and overlay patches live in `overlays/patches/<package>/`.

### Command-line tools

Write our command-line tools in Blood, and scripts that do one straightforward thing in Bash.
Follow [`docs/command-line-tools.md`](docs/command-line-tools.md), which has the standard every
tool meets, the shared library and the Nix builder (`pkgs/cli/blood-kit`). Use `curl`, `ssh`,
`sops` and similar for anything secret or encrypted, never Blood's own encryption or TLS.
Existing tools keep their language until they are ported. `nix-land`, `repo-land` and `host-switch`
are ported, and their Bash versions stay installed as `nix-land-bash`, `repo-land-bash` and
`host-switch-bash` (each package's `bash` attribute) until the new ones have landed real work
several times. Change a rule in both versions until then.

### Tasks

"Create tasks" means create native Claude tasks only. Don't start work on them
until told.

### Working here

Format and lint with `nix fmt` (treefmt: deadnix, statix and nixfmt for Nix,
shellcheck and shfmt for shell, ruff for Python, StyLua for Lua and Luau).
Workers skip the full suite and `nix flake check` for landing. Optionally run only
an individual test that directly covers the change, for example
`nix build '.#packages.x86_64-linux.nix-land.tests.landing'`.
Never write a made-up password or token into a test, in a URL either: generate it when the test runs.
Prefer evaluating or building the affected host before applying it. Only
Tohru switches hosts (`users/jesse/claude/rules/host-switch.md`). `home` is switched by `nix-land` or
`host-switch`, and the other hosts are applied with `nh os switch`, `media` only from another host,
with `--target-host` (`docs/bootstrap.md`). No host needs
`--impure`. Don't copy secrets into the repository.

Tohru, the Orca bot started in `/home/jesse/.orca/bots/tohru`, merges finished
work to `main` and switches `home` when it judges the switch safe, without asking again. Every other agent,
including Orca workers and sandboxed agents, commits on its branch and reports
instead. Jesse requests agent reviews of this repository only when he explicitly asks for one.
Automated checks still apply. To land a branch, Tohru runs `nix-land <branch> --expect <sha>` (merge, checks, push,
`host-switch`, idle bot sandbox restarts; last line `LANDED <sha>` or
`FAILED <stage> <reason>`). Live `nix-land` runs only `no-committed-secrets`, `betterleaks-allowlist`,
`rust-lints-library` and `ts-lints`, then builds `home`
before pushing, so a separate pre-land `--dry-run` is optional. To switch by hand, Tohru commits on `main`, pushes it, builds the
host, then runs `host-switch --main`. Each landing validates flake structure and local outputs in one pure
evaluation, batches the four checks in one build, and builds `home` separately (never evaluating
multiple hosts at once), scaling cores dynamically up to ~90% of CPU with automatic fallback to
`--max-jobs 1 --cores 4` on cgroup OOM.
Root's `host-switch` service prepares the pinned home build before the push and reuses it at activation.
It builds from its own copy of the commit in `/var/lib/host-switch/nix.git`, which no sandbox may ever
mount, and only the derivation that `nix-land` or `host-switch` evaluated in a clone of its own
(`docs/host-switch.md`).
Activation requires that commit to be the head of local and GitHub `main` and
`git-repo-guard ~/nix` to pass, since sandboxes can write parts of
`~/nix/.git` but not push. `nix-land` likewise requires local `main` to equal `origin/main`,
and both run git without the repository's hooks or fsmonitor.
The command waits and prints the result. To see the service log, run
`journalctl -u host-switch.service` on home. A switch that restarts Docker also restarts the
sandboxes, including the one that asked.

Other repositories' reviewed branches land through `repo-land` (`pkgs/cli/repo-land/`), which
queues per repository, copies the reviewed commit out of the sandbox-writable repository
with plain file reads (Git never runs there), rebases onto `main`, refuses unless
`git range-diff` shows every reviewed patch unchanged, tests and pushes. It never moves a
local branch: it writes the landing into the repository as a new pack and
`refs/repo-land/landed` (compare-and-swap) and prints the `git merge --ff-only` that brings
`main` up to date. It refuses the nix repository.

## Desktop design

`docs/design.md` describes the `home` desktop's design language: color roles,
type, glass, menu anatomy, motifs and motion. Follow it for any visual change
to the desktop, and update it when the language changes.

## Updating inputs

Read [`docs/updating.md`](docs/updating.md) before you move an input, a version or a
pin, or change a package or patch it covers. Before you change `pkgs/vendor/orca-ade`, read
[`docs/updating-orca.md`](docs/updating-orca.md) instead: its first sections, then the
heading of each patch you touch.

These files are the single source for update rules (coupled and commit-pinned
inputs, manual pins, stateVersion). Edit them rather than
restating rules here. On top of them, for agents:

- Build the affected host
  (`nix build '.#nixosConfigurations.<host>.config.system.build.toplevel'`) before
  proposing an apply. Only Tohru runs `nh os switch`, `nixos-rebuild switch`,
  `home-manager switch` or `host-switch`.
- `git add` new files before evaluating; flakes only see tracked files.
- Never bump `system.stateVersion` or `home.stateVersion`, and never hand-edit
  `hardware-configuration.nix`.
- The `home` Hyprland and Tohru desktop is fully declared under
  `users/jesse/hyprland-desktop/` and must not gain a dependency on the old
  `~/env` dotfiles checkout.
