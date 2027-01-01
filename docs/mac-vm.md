# Installing `mac-vm`

`mac-vm` is an aarch64 NixOS guest in VMware Fusion on the work Mac. It has
work tools only: its profile leaves out
[`features/personal.nix`](../users/jesse/features/personal.nix), which holds what
only jesse's own machine, `home`, gets. GDM logs into `home`'s Hyprland and Tohru desktop,
with these differences:

- Tohru's voice is off (`programs.tohru.assistant.voice.enable = false`): the
  package has no voice service, so nothing opens the microphone or loads a speech
  model. The bar, launcher, panels, lock screen,
  notifications and the assistant's text popup run as on `home`.
- The assistant answers locally through the signed-in Claude CLI, with Orca
  context, instead of through an Orca bot, since the VM's Orca has no Tohru bot.
- The plugin's focus dips and file-chooser sheet need function hooks, which
  Hyprland only has on x86_64; the title bars and the launcher's recession work.
- A still wallpaper replaces the videos, since Fusion has no video decoding or
  Vulkan driver, and Hyprland draws a software cursor.
- GDM stays the login screen rather than Tohru's greeter.

It runs the agent sandbox's `work` variant
(`pkgs.agent-sandbox.override { variant = "work"; }`): Claude Code and Codex
only, behind the egress proxy, with the runner and Compose stacks under gVisor,
the sandbox display and Orca's integration, and none of `home`'s GPU, Steam,
Unreal, local models, 3D or research tooling. It mounts `~/projects`,
`~/orca/workspaces`, `~/nix` (read-only), the Orca bot homes, `~/Downloads` and
`~/.claude/projects`, and uses the VM's virtual GPU at `/dev/dri` for its
display. `pkgs/sandbox/agent-sandbox/work.md` tells the agents what differs.

Before installing anything on the Mac, check that its management allows Fusion.

## 1. On `home`: publish the flake

The VM clones this repository from GitHub, so push the commit with `mac-vm` on it:

```sh
git -C ~/nix push
```

## 2. On the Mac: install Fusion and create the VM

```sh
brew install --cask vmware-fusion        # or download it from Broadcom
curl -L -o ~/Downloads/nixos-aarch64.iso \
  https://channels.nixos.org/nixos-26.11/latest-nixos-minimal-aarch64-linux.iso
```

The ISO must be aarch64; Fusion on Apple silicon doesn't run x86_64 guests.

In Fusion:

1. Choose File → New and drag in `nixos-aarch64.iso`.
2. Pick Linux → Other Linux 6.x kernel 64-bit Arm.
3. Choose Customize Settings and set:
   - Processors & Memory: 16 GB and about 6 cores, fewer than the Mac has.
   - Hard Disk: about 200 GB, NVMe.
   - Display: Accelerate 3D Graphics on.
4. Boot the VM.

## 3. In the installer: open SSH

The installer runs sshd. Give its `nixos` user a password and note the VM's
address:

```sh
passwd
ip -4 addr
```

## 4. In the installer: partition and install

The checked-in [`hardware-configuration.nix`](../hosts/mac-vm/hardware-configuration.nix)
mounts the partitions by the labels `nixos` and `boot`, so keep those labels.
Check the disk name with `lsblk` first; Fusion's NVMe disk is `nvme0n1`.

```sh
sudo -i
export NIX_CONFIG='experimental-features = nix-command flakes'

parted -s /dev/nvme0n1 -- mklabel gpt \
  mkpart ESP fat32 1MiB 1GiB set 1 esp on \
  mkpart root ext4 1GiB 100%
mkfs.fat -F 32 -n boot /dev/nvme0n1p1
mkfs.ext4 -L nixos /dev/nvme0n1p2
mount /dev/disk/by-label/nixos /mnt
mkdir -p /mnt/boot
mount -o umask=077 /dev/disk/by-label/boot /mnt/boot

nix-shell -p git --run 'git clone https://github.com/malinoskj2/nix /mnt/home/jesse/nix'

cd /mnt/home/jesse/nix
nixos-generate-config --root /mnt --show-hardware-config > hosts/mac-vm/hardware-configuration.nix
nix-shell -p git --run 'git add hosts/mac-vm/hardware-configuration.nix'

nixos-install --flake .#mac-vm
nixos-enter --root /mnt -c 'passwd jesse && chown -R jesse:users /home/jesse'
reboot
```

If `mac-vm` isn't on `main` yet, clone its branch with `-b <branch>`. The
install builds Codex, Orca and a few local packages from source, since
no binary cache has them for aarch64.

## 5. First login

Log in as jesse at GDM, which starts Hyprland. For two monitors, choose View →
Use All Displays in Full Screen and then View → Full Screen. Fusion names them
`Virtual-1` (the main monitor, with the bar and numbered workspaces) and
`Virtual-2`; set their modes and positions in `desktop.monitors` in
[`profiles/mac-vm.nix`](../users/jesse/profiles/mac-vm.nix).

Check that the desktop renders on the GPU. The renderer should be SVGA3D, not
llvmpipe:

```sh
nix shell nixpkgs#mesa-demos -c glxinfo -B | grep -i renderer
```

Fusion has no hardware video decoding, so mpv decodes on the CPU. Pleamar draws
the Tohru shell through Vulkan, which Fusion lacks, so it runs on Lavapipe on the
CPU; if the bar doesn't appear, check `journalctl --user -u tohru-bar` and try
`PLEAMAR_SWAPCHAIN=1` (`systemctl --user set-environment PLEAMAR_SWAPCHAIN=1`,
then `systemctl --user restart tohru-bar`).

Check the desktop:

```sh
systemctl --user status tohru-bar tohru-launcher tohru-session tohru-notifications tohru-polkit wallpaper-still
hyprctl desktop-effects-capabilities   # lists title-bars and recession
tohru doctor --json | jq '.assistant'
command -v tohru-voice || echo "no voice service"
```

Then press Super+Space for the launcher, Super+Escape for the session menu, and
open the assistant popup from the bar's dragon. Sign in to Claude (`claude`)
first, since the popup answers through it.

Commit the generated hardware configuration:

```sh
git -C ~/nix commit -m "Add mac-vm's hardware configuration"
```

From then on, `nh os switch` applies the flake as on the other hosts.

## 6. Secrets and the sandbox

The VM declares no secrets yet, so the broker's egress proxy and the sandboxes
work before its secret store exists; the proxy starts in `log` mode. Set the
store up as in [One-time setup on a host](secrets.md#one-time-setup-on-a-host)
before adding a work token; it then unlocks when jesse logs in at GDM. Check a
sandbox:

```sh
sandbox claude
sandbox-smoke    # inside it; the GPU checks are skipped
```

Sandboxes and Nix builds share an 11G slice, with 9G for the sandboxes.
