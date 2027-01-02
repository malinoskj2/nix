# Bootstrapping a host

## NixOS

A fresh install has no git and no flakes. Enable both for the session, then
clone the flake and switch to it:

```sh
nix-shell -p git
export NIX_CONFIG='experimental-features = nix-command flakes'
git clone https://github.com/malinoskj2/nix /home/jesse/nix
cd /home/jesse/nix
nixos-rebuild switch --sudo --flake .#<host>
```

`/home/jesse/nix` is the flake path [`nh`](https://github.com/nix-community/nh)
is configured with. `pi` has no `jesse` account, so clone it anywhere and pass
that checkout to nh explicitly: `nh os switch <path>`.

`--sudo` builds as your user, so `git` and `NIX_CONFIG` stay in effect, and
uses sudo only to activate. After the first switch, both are installed and
configured, and `nh os switch` applies the flake from the checkout.

For a new machine:

1. Add `hosts/<host>/configuration.nix`, with `networking.hostName` set to
   `<host>`.
2. Save the output of `nixos-generate-config --show-hardware-config` next to it
   as `hardware-configuration.nix`.
3. Add the host to the list in [`flake.nix`](../flake.nix).
4. If jesse logs in to it, import
   [`hosts/common/users/jesse`](../hosts/common/users/jesse).
5. If it gets Home Manager, also import
   [`hosts/common/users/jesse/interactive.nix`](../hosts/common/users/jesse/interactive.nix)
   and add `users/jesse/profiles/<host>.nix`. The profile is looked up by
   `networking.hostName`, so the file name must match it.
6. `git add` the new files.

### `media`

`media` has no checkout of this repository. It's deployed from another host,
which pushes the configuration to it:

```sh
nh os switch ~/nix -H media --target-host media --build-host media
```

`media` is the `~/.ssh/config` alias (jesse, port 2222). nh asks for jesse's
sudo password on `media`. Its containers aren't part of this configuration:
the private media-stack repository deploys them.

For a new install, install NixOS with SSH and jesse's key, then, before the
first deploy, create jesse's password hash. Accounts come only from the
config, so without this file jesse's password is locked and sudo stops
working:

```sh
sudo sh -c 'umask 077; mkpasswd -m yescrypt > /secret/jesse.passwd'
```

### `mac-vm`

`mac-vm` is an aarch64 NixOS guest in VMware Fusion on the work Mac. It
installs differently from the other hosts, from the Mac through the installer
ISO; follow [`mac-vm.md`](mac-vm.md).

### `home`: Secure Boot

`home` boots through Limine with Secure Boot, and the Limine installer stops if
no sbctl keys exist. Before the first switch, set it up once, before enabling
Secure Boot in firmware:

1. Put Secure Boot into Setup Mode (clear the enrolled keys).
2. Run `sudo sbctl create-keys`.
3. Run `sudo sbctl enroll-keys -m -f`; `-m` keeps Microsoft's CAs so Windows
   still boots.
4. Switch, then check with `sudo sbctl verify`.
5. Enable Secure Boot in firmware.

The switch is the `nixos-rebuild switch` above on a fresh install, or
`nh os switch` once the flake is applied. Until that switch installs sbctl, run
sbctl through `nix-shell -p sbctl`.

### Steam library on the scratch SSD

On `home`, `steam-scratch-library.service` creates `/mnt/scratch/SteamLibrary`
only on the configured writable XFS SSD. Check `findmnt -M /mnt/scratch` and
`journalctl -b -u steam-scratch-library` before registering it. An absent
drive, a symlink, or an existing directory Jesse cannot use requires attention.

`mnt-scratch.mount` refuses manual stops and restarts, so a switch that changes
the drive's type or device leaves it mounted, reports `Failed to restart
mnt-scratch.mount` and exits 4 once. The change applies at the next boot. A live
rollback to a generation without that refusal can still unmount the drive.

In Jesse's desktop Steam client, open **Settings → Storage**. If the path is
absent, use **Add Drive** and choose `/mnt/scratch/SteamLibrary` as the folder.
Keep the current default. Steam owns its library list and saves the selection.
After Steam next reopens, check that both locations appear and the new one is
selectable in the install dialog. Cancel before installing anything.

### `home`: SSH into agent sandboxes

`~/.ssh/config` is hand-written, and Home Manager puts the `sandbox-*` host
entry for [`agent-sandbox`](../users/jesse/agent-sandbox.nix) in
`~/.ssh/config.d/`. Add this line to the top of `~/.ssh/config`, above any
`Host` block, so that the entry applies to every host:

```
Include config.d/*
```

Then `ssh sandbox-<name>` starts the `agent-sandbox@sandbox-<name>` user unit
and connects to its container.

Nix rebuilds leave running sandbox services alone, including when the sandbox
package changes. Updated launchers and images apply the next time a sandbox
starts. The installed `switch-and-reset-sandboxes` command also preserves
running sandboxes by default; pass `--reset-sandboxes` to restart the active
sandbox services on a new image after rebuilding. They start again even if the
old image can't be removed.
