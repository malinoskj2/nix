# Backup

`home` backs itself up every night to the media host with
[restic](https://restic.net/). restic encrypts and compresses everything on
`home` before it leaves; the media host only ever stores ciphertext. Snapshots
are kept for 30 days.

| Piece | Where |
| --- | --- |
| Backup jobs | [`hosts/home/backup.nix`](../hosts/home/backup.nix) |
| Repository server and pruning | [`hosts/media/backup-target.nix`](../hosts/media/backup-target.nix) |
| Repository | `/mnt/media3/backups/restic/home` on media (the media3 disk) |
| Transport | restic's REST backend to `rest-server --append-only` at `https://192.168.1.200:8470/home/`, TLS 1.3 only |

## How it works

- **Nightly between 03:30 and 03:40** (`restic-backups-home.timer`, catching up after a missed
  night), `restic-backups-home` takes a snapshot tagged `home` of code,
  worktrees, Orca and bot state, agent transcripts and configs, SSH and GnuPG
  keys, documents, pictures, browser profiles, unmanaged app state and the
  root-only state in `/var/lib` (the sops file, the agent vault, mail broker
  state, Secure Boot keys). Dependencies, build outputs, caches, sandbox homes,
  Steam, models and `.tmp`/`tmp` scratch are excluded, and so are the course
  photos in Lucoa's bot folder, a copy from a River Boy worktree. Orca's SQLite
  databases (`agent-session-domain`, `orchestration`, `agent-model-catalog` and
  `mobile-notification-dismissals`) are copied with SQLite's online backup first,
  so the snapshot holds a consistent copy rather than a file caught mid-write.
  A missing one is skipped, but if a copy fails, the whole run fails.
  `declarative_performance_observer.db` holds only transient performance data,
  and Orca keeps it locked, so it isn't backed up.
- After the main job finishes (even if it failed), `restic-backups-home-reports` stores the reports kept from
  `.tmp` and `tmp` scratch directories (everything under `.tmp/docs/`, and
  `.md`, `.html` and `.pdf` files under 16 MiB elsewhere in them) as one tar
  stream, `tmp-reports.tar`, in a snapshot tagged `reports`. restic can't
  re-include files below an excluded directory, so they can't go in the main
  snapshot. A `find` error or a file `tar` can't read fails the run; a report
  that changed while it was read still goes in, with a warning.
- Both pack with `--pack-size=64` and `--compression=auto`, and run at idle
  CPU and I/O priority with sleep inhibited.
- **The media host only accepts additions.** rest-server runs in append-only
  mode, so `home` can add snapshots but can't delete or rewrite existing ones,
  and it refuses uploads once the repository passes 300 GB (`--max-size`).
  Forgetting old snapshots therefore runs on media: `restic-home-prune` at
  13:00 stops rest-server, removes every lock (`restic unlock --remove-all`),
  runs `restic forget --group-by host,tags --keep-within 30d --prune`, then
  `restic check` (structural only, never `--read-data`), and starts the rest-server socket
  again, also when a step fails. A backup still running at 13:00 is cut off
  and fails. `--keep-within` counts from each group's newest snapshot, so if
  backups stop, the last 30 days of them are kept rather than aged out.
- **Status.** After every run, each job records its result and exit status in
  `/var/lib/restic-home/`. A user timer checks every six hours and sends a
  desktop notification when a run failed, when restic saved an incomplete
  snapshot (exit status 3: some files couldn't be read), when the reports run
  warned, or when the last success is more than 26 hours old.
- **Folders on other disks.** `--one-file-system` keeps restic on the disk of
  each listed path, so a folder below one that is a separate mount is skipped
  without an error. Before each run, `restic-home-mounts` compares the mounts
  with the listed paths and excludes. The backup still runs, but the same
  timer sends a critical notification naming each skipped mount. To fix one,
  add its mount point to `paths` or exclude it.
- **While the secret store is locked** (after a reboot, before you log in), the
  backup is skipped, not failed. Only the staleness warning reports it.

## What append-only does and doesn't protect

Append-only plus the automated prune protects history against accidental
deletion and against naive ransomware or a rogue agent on `home` that deletes or
overwrites files through rest-server. It does **not** protect against a
restic-aware attacker who holds `home`'s repository key: they can upload index
and snapshot files that the next prune on media trusts, and make it delete data
that live snapshots still need
([restic/restic#5041](https://github.com/restic/restic/issues/5041)). The
structural check after each prune would then fail, but the data would already
be gone.

## Keys and where they live

The repository has one master key, wrapped by several restic keys. Any one of
them opens it:

| Key | Lives in | Used by |
| --- | --- | --- |
| `restic-home-password` | `home`'s [secret store](secrets.md), root `0400` at `/run/secrets/restic-home-password` while unlocked | the nightly backup and `sudo restic-home` |
| media's prune key | `/secret/restic-home-prune.password` on media, root `0400` | `restic-home-prune` |
| your offline key | your password manager (and paper) | recovery only |

Two more secrets protect the connection, not the data:

- `restic-home-rest` holds `RESTIC_REST_USERNAME=home` and
  `RESTIC_REST_PASSWORD=…`; media keeps only its bcrypt hash in
  `/var/lib/restic-rest-server/htpasswd`.
- `restic-home-cacert` holds media's self-signed certificate, which `home`
  trusts as the only root for this connection (`RESTIC_CACERT`). It's public;
  the private key stays in `/var/lib/restic-rest-server/tls.key` on media.

**If every key's password is lost, the backup is lost.** There is no reset and
no way around the encryption. The secret store's copy can't help you when
`home` itself is gone: the sops file is inside the backup, and the backup needs
the password to open. Keep the offline key, and check you can find it.

## First deployment

1. **Check the hosts before switching.** On home, identify the NFS mount and
   current users. On media, confirm the mounted ext4 disk has UUID
   `da01f4dd-a667-4b50-9558-5a60e3015f0a`, check free space and inspect
   the ownership, permissions and type of each existing directory.

   ```sh
   findmnt -T /mnt/media3
   sudo nix shell 'nixpkgs#psmisc' -c fuser -vm /mnt/media3
   ssh media 'id jesse; findmnt --mountpoint /mnt/media3 -o TARGET,SOURCE,FSTYPE,UUID; df -h /mnt/media3'
   ssh -t media 'sudo namei -l /mnt/media3/backups/restic/home; sudo exportfs -v'
   ```

   A missing repository is expected on a fresh installation. Resolve an
   unexpected mount, symlink or existing repository before proceeding. Confirm
   jesse has UID 1000 and the group `users` has the GID configured on media
   (`ssh media getent group users`). Record the current owner and mode of
   `backups` before activation changes them. Check scheduled jobs, services
   and sandbox workloads with their owners for writers that need another UID
   or need to create entries directly under `backups`. The open-file check
   only covers running processes. Resolve those dependencies before switching.

2. **Provision the two home secrets.** With the store unlocked, check
   `secret list` first and keep any existing credentials. For a new
   repository, generate and save its password in your password manager, then
   enter it at the hidden prompts. Create the REST login through a pipe in a
   shell with tracing disabled.

   ```bash
   secret add restic-home-password
   (
     set -eo pipefail
     password=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
     printf 'RESTIC_REST_USERNAME=home\nRESTIC_REST_PASSWORD=%s\n' "$password" |
       secret add restic-home-rest
   )
   ```

3. **Deploy the reviewed configuration.** Tohru lands and switches home,
   then switches media from the same landed revision with
   `nh os switch ~/nix -H media --target-host media --build-host media`.
   Run `secret apply` on home. Check `secret list` for both deployed
   entries. On media, repeat the mount and export checks. Expect
   `all_squash` for the home client, `backups` owned by root:root at 0755
   and `backups/restic` owned by restic:restic at 0700.

4. **Run the authorized one-time Ops setup from home.** The prepared handoff
   script is `.tmp/ops/restic-media-setup.sh` in the backup worktree. Ops
   runs it interactively with Bash after both switches. It installs the bcrypt
   login hash and TLS keypair on media, pins the public certificate on home
   as `restic-home-cacert` and applies it. It checks authenticated and
   unauthenticated TLS access, initializes the repository if needed, adds
   the separate media prune key, installs its password and runs a prune and
   structural check. Check the certificate fingerprints match and the socket
   is active before continuing.

5. **Verify the offline key.** Save a separate passphrase offline, then run
   `sudo restic-home key add --host offline --user jesse` and enter that
   passphrase at restic's hidden prompts. Test the saved value in Bash
   without echoing it or using home's configured password.

   ```bash
   sudo -v
   (
     set -eo pipefail
     read -rsp 'Offline passphrase: ' passphrase
     printf '\n' >&2
     printf '%s\n' "$passphrase" | sudo -n restic-home --password-file /dev/stdin snapshots
   )
   ```

6. **Run the first backup and verify a restore.** Run the following on home
   while its checkout stays at the same revision. Wait for both jobs to
   finish. Check both result files for `success 0`, inspect the reports
   warnings file if present, and confirm both tagged snapshots exist.
   Substitute the new home snapshot ID for `SNAPSHOT_ID`. A successful
   `cmp` verifies the bytes of the restored sample in a fresh directory.

   ```sh
   sudo systemctl start restic-backups-home
   journalctl -u restic-backups-home -u restic-backups-home-reports --since today
   cat /var/lib/restic-home/*.result
   sudo restic-home snapshots --tag home --latest 1
   sudo restic-home snapshots --tag reports --latest 1
   sample=$(mktemp -d)
   sudo restic-home restore SNAPSHOT_ID --target "$sample" --include /home/jesse/nix/flake.nix
   sudo cmp /home/jesse/nix/flake.nix "$sample/home/jesse/nix/flake.nix"
   ```

## Day to day

Every command runs as root through the `restic-home` wrapper, which carries
the repository, password, certificate and REST login:

```sh
sudo restic-home snapshots                       # what's there
sudo restic-home ls latest --tag home /home/jesse/nix
sudo restic-home dump latest --tag home /home/jesse/nix/flake.nix > /tmp/flake.nix
sudo restic-home stats --mode raw-data           # stored size, after dedup and compression
sudo systemctl start restic-backups-home         # a backup now
journalctl -u restic-backups-home -u restic-backups-home-reports
cat /var/lib/restic-home/*.result                # time, result and exit status of each job's last run
```

To restore a report from scratch directories, extract it from the tar stream
(the paths inside have no leading `/`):

```sh
sudo restic-home dump latest --tag reports /tmp-reports.tar |
  tar -x -C /var/tmp/restore home/jesse/projects/<project>/.tmp/docs/<file>
```

## If `home` is gone

1. Reinstall NixOS on the new machine from the flake ([bootstrap.md](bootstrap.md)).
2. Run `secret init` with your age recovery key, as [secrets.md](secrets.md)
   describes, and add `restic-home-password` with your **offline key's**
   password, and a new `restic-home-rest`.
3. Have Ops rerun the media setup script. It installs the new REST login's
   hash on media, keeps the existing certificate and pins it as
   `restic-home-cacert`, and sees the repository already exists.
4. `sudo restic-home snapshots`, then restore what you need with
   `sudo restic-home restore latest --tag home --target /var/tmp/restore --include <path>`.
   `/var/lib/secrets` in the snapshot holds the old sops file; restore it with
   your recovery key as [secrets.md](secrets.md) describes.

If the REST server isn't available, the repository can be opened directly on
media as root: `restic -r /mnt/media3/backups/restic/home --no-cache snapshots`
with any key's password.

## Limits

- One copy, on one disk in the same house: the media3 disk has no redundancy
  and nothing is off-site.
- `/mnt/media3` is also exported to `home` over NFS and Samba. The NFS export
  squashes every client user, root included, to jesse, and Samba only lets
  jesse in. The repository belongs to the `restic` user with mode `0700`, under
  `/mnt/media3/backups`, which root owns with mode `0755`, so jesse can't read
  or change it, or move it out of `backups`, by either route. Its other
  subdirectories, such as `backups/secrets`, keep their owners, but jesse can no
  longer create entries directly in `/mnt/media3/backups`.
- jesse can write to `/mnt/media3` itself, though, so anything on `home` can rename
  `backups` away, with the repository inside it, and leave a symlink or a
  directory of its own in its place. Before rest-server or the prune starts,
  `restic-data-directory` checks the path: it refuses a symlink at `backups` or
  `backups/restic` and a `restic` directory the `restic` user doesn't own, which
  keeps rest-server and the prune down. A new, empty `backups` gets an empty
  `restic` directory, and the next backup fails because there's no repository
  there. The check runs at startup. It cannot prevent a rename after validation or
  pin the path while either service runs. A failed or stale backup is reported
  by the watcher on `home`. For a rename alone, the history remains
  in the renamed directory: find it with `ls -la /mnt/media3` on media and move
  it back as root.
