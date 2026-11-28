# Installing `mac-vm`

`mac-vm` is an aarch64 NixOS guest in VMware Fusion on the work Mac. It has
work tools only: its profile leaves out
[`features/personal.nix`](../users/jesse/features/personal.nix), which holds what
only jesse's own machines get. Tohru only builds for x86_64-linux, so until it
builds for aarch64 the VM runs a minimal GNOME (the shell and its settings, none
of GNOME's apps) instead of `home`'s Hyprland desktop.

It runs the agent sandbox's `work` variant
(`pkgs.agent-sandbox.override { variant = "work"; }`): Claude Code and Codex
only, behind the egress proxy, with the runner and Compose stacks under gVisor,
the sandbox display and Orca's integration, and none of `home`'s GPU, Steam,
Unreal, local models, 3D or research tooling. It mounts `~/projects`,
`~/orca/workspaces`, `~/nix` (read-only), the Orca bot homes, `~/Downloads` and
`~/.claude/projects`, and uses the VM's virtual GPU at `/dev/dri` for its
display. `pkgs/agent-sandbox/work.md` tells the agents what differs.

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
  https://channels.nixos.org/nixos-26.05/latest-nixos-minimal-aarch64-linux.iso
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

Log in as jesse at GDM. For two monitors, choose View → Use All Displays in
Full Screen and then View → Full Screen, and arrange them in GNOME's Displays
settings.

Check that the desktop renders on the GPU. The renderer should be SVGA3D, not
llvmpipe:

```sh
nix shell nixpkgs#mesa-demos -c glxinfo -B | grep -i renderer
```

Fusion has no hardware video decoding, so mpv decodes on the CPU.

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
