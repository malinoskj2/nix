# Switching `home`

`host-switch.service` runs as root and activates a commit of this repository on `home`. `nix-land`
asks it to prepare a landing before the push and to activate it after, and `host-switch --main`
switches to the published head of `main`. `host-switch` without an option prints its usage and
changes nothing. Both ways work the same:

1. The caller fetches the commit into a temporary clone, evaluates `home` there with iets, and sends
   the service the commit and the derivation it got.
2. The service fetches the commit from `~/nix` into its own repository, evaluates `home` from there
   with real Nix, and stops if the derivation is another one.
3. It builds exactly that derivation and activates the result.

Agent sandboxes can write `~/nix/.git/objects`, and neither Git nor iets notices when an object there
no longer matches its ID. A fetch does, because it names every object it receives by hashing it. So a
replaced object stops the switch, and one replaced after the fetch isn't read at all.

## The host-only repository

The service builds from `/var/lib/host-switch/nix.git`, a bare repository that belongs to `jesse` in
a directory that belongs to root. No sandbox mounts anything there, and the launcher's tests fail if
one ever does. systemd-tmpfiles creates the directory empty when the system is activated, and the
first request after that fills it, with about 75 MB. Nix keeps a clone of its own under
`~/.cache/nix`, which sandboxes don't mount either.

Before each build the service checks that the repository is there, borrows no objects from another
one and passes `git fsck`. If not, it builds nothing and says so. It never repairs the repository or
reads `~/nix` instead. To start over, which loses nothing:

```sh
sudo rm -rf /var/lib/host-switch/nix.git
sudo systemd-tmpfiles --create --prefix=/var/lib/host-switch
```

## When it refuses

`journalctl -u host-switch.service` has the details.

- **The host-only repository is missing or broken.** Start it over as above.
- **It cannot copy the commit with every object's hash intact.** An object in `~/nix` is missing or
  has been replaced. `git -C ~/nix fsck --full` names it. Find out what wrote it before you repair
  it, since only a sandbox or a failing disk would.
- **The commit evaluates to another derivation than expected.** The two evaluations saw different
  content, or iets and real Nix disagree. Evaluate the commit with both in a fresh clone from GitHub.
  If they disagree there too, it is iets: land with `IETS_NIX_FALLBACK=always nix-land ...` until it
  is fixed.
- **The installed service is older than the command.** The service, `host-switch` and `nix-land` come
  from the same system generation and only work together. Use the ones in
  `/run/current-system/sw/bin`.

## If a landing tool itself is broken

`nix-land`, `repo-land` and `host-switch` are written in Blood. The Bash versions they replaced are
installed too, as `nix-land-bash`, `repo-land-bash` and `host-switch-bash`, so a fault in a new one
never blocks its own fix. They take the same options and use the same locks and service.
`nix-land-bash` calls `host-switch-bash`.

Both versions and the service check a repository with the same `git-repo-guard`. There is one copy
of that security check on purpose, so if it's the guard that refuses a good repository or crashes,
nothing lands and nothing switches, in Blood or in Bash. Publish its fix from a fresh clone, which
needs no guard because no sandbox can reach it:

```sh
clone=$(mktemp -d)
git clone https://github.com/malinoskj2/nix.git "$clone/nix"
cd "$clone/nix"
git fetch ~/nix refs/heads/BRANCH
git merge --no-edit FETCH_HEAD
git diff origin/main
git push origin main
nh os switch "$clone/nix"
nix run '.#git-repo-guard' -- ~/nix && git -C ~/nix pull --ff-only
```

Read the diff before the push, since nothing else has checked it. The last line brings `~/nix` up
to date once the fixed guard accepts it.

## Rolling back

`sudo nixos-rebuild switch --rollback`, or the previous generation in the boot menu, brings back the
earlier service together with its `nix-land` and `host-switch`. Then revert the commit on a branch
and land it as usual. `/var/lib/host-switch` can stay, or be deleted once no generation you use needs
it.

If the service refuses everything and a rollback isn't wanted, switch from a fresh clone, which no
sandbox can reach:

```sh
clone=$(mktemp -d)
git clone https://github.com/malinoskj2/nix.git "$clone/nix"
nh os switch "$clone/nix"
```
