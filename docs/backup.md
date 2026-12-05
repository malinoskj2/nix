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
| Transport | restic's REST backend to `rest-server --append-only` at `http://192.168.1.200:8470/home/` |

## How it works

- **Nightly at 03:30** (`restic-backups-home.timer`, catching up after a missed
  night), `restic-backups-home` takes a snapshot tagged `home` of code,
  worktrees, Orca and bot state, agent transcripts and configs, SSH and GnuPG
  keys, documents, pictures, browser profiles, unmanaged app state and the
  root-only state in `/var/lib` (the sops file, the agent vault, mail broker
  state, Secure Boot keys). Dependencies, build outputs, caches, sandbox homes,
  Steam, models and `.tmp`/`tmp` scratch are excluded. Orca's SQLite
  databases are copied with SQLite's online backup first, so the snapshot holds
  a consistent copy rather than a file caught mid-write.
- Right after it, `restic-backups-home-reports` stores the reports kept from
  `.tmp` and `tmp` scratch directories (everything under `.tmp/docs/`, and
  `.md`, `.html` and `.pdf` files under 16 MiB elsewhere in them) as one tar
  stream, `tmp-reports.tar`, in a snapshot tagged `reports`. restic can't
  re-include files below an excluded directory, so they can't go in the main
  snapshot.
- Both pack with `--pack-size=64` and `--compression=auto`, and run at idle
  CPU and I/O priority with sleep inhibited.
- **The media host only accepts additions.** rest-server runs in append-only
  mode, so `home`, or anyone who takes it over, can add snapshots but can't
  delete or rewrite existing ones. Forgetting old snapshots therefore runs on
  media: `restic-home-prune` at 13:00 runs
  `restic forget --group-by host,tags --keep-within 30d --prune`, then
  `restic check` (structural only, never `--read-data`). `--keep-within` counts
  from each group's newest snapshot, so if backups stop, the last 30 days of
  them are kept rather than aged out.
- **While the secret store is locked** (after a reboot, before you log in), the
  backup is skipped, not failed. A user timer checks every six hours and sends
  a desktop notification when a run failed or the last success is more than 26
  hours old.

## Keys and where they live

The repository has one master key, wrapped by several restic keys. Any one of
them opens it:

| Key | Lives in | Used by |
| --- | --- | --- |
| `restic-home-password` | `home`'s [secret store](secrets.md), root `0400` at `/run/secrets/restic-home-password` while unlocked | the nightly backup and `sudo restic-home` |
| media's prune key | `/secret/restic-home-prune.password` on media, root `0400` | `restic-home-prune` |
| your offline key | your password manager (and paper) | recovery only |

The REST login is separate: `restic-home-rest` in the secret store holds
`RESTIC_REST_USERNAME=home` and `RESTIC_REST_PASSWORD=…`, and media keeps only
its bcrypt hash in `/var/lib/restic-rest-server/htpasswd`. It only lets a
client talk to the server; it can't decrypt anything.

**If every key's password is lost, the backup is lost.** There is no reset and
no way around the encryption. The secret store's copy can't help you when
`home` itself is gone: the sops file is inside the backup, and the backup needs
the password to open. Keep the offline key, and check you can find it.

## Day to day

Every command runs as root through the `restic-home` wrapper, which carries
the repository, password and REST login:

```sh
sudo restic-home snapshots                       # what's there
sudo restic-home ls latest --tag home /home/jesse/nix
sudo restic-home dump latest --tag home /home/jesse/nix/flake.nix > /tmp/flake.nix
sudo restic-home stats --mode raw-data           # stored size, after dedup and compression
sudo systemctl start restic-backups-home         # a backup now
journalctl -u restic-backups-home -u restic-backups-home-reports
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
3. Have Ops rerun the media setup script, which installs the new REST login's
   hash on media; it sees the repository already exists and doesn't
   initialize it.
4. `sudo restic-home snapshots`, then restore what you need with
   `sudo restic-home restore latest --tag home --target /var/tmp/restore --include <path>`.
   `/var/lib/secrets` in the snapshot holds the old sops file; restore it with
   your recovery key as [secrets.md](secrets.md) describes.

If the REST server isn't available, the repository can be opened directly on
media: `sudo -u restic restic -r /mnt/media3/backups/restic/home --no-cache snapshots`
with any key's password.

## Limits

- One copy, on one disk in the same house: the media3 disk has no redundancy
  and nothing is off-site.
- `/mnt/media3` is also exported to `home` over NFS. The repository directory
  belongs to the `restic` user with mode `0700`, so jesse and agents on `home`
  can't reach it that way, but root on `home` could act as that user over NFS.
  Append-only protects history from anything short of root on `home`.
