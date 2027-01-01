# Secrets

All of a host's secrets live in one
[sops](https://github.com/getsops/sops)-encrypted file, decrypted by
[sops-nix](https://github.com/Mic92/sops-nix) into `/run/secrets` once jesse
logs in (see [Locked and unlocked](#locked-and-unlocked)). Each
secret has exactly one kind of consumer:

- **Host**: a host user or service, such as jesse's own tools (the Venice API
  key for OpenCode) or a system service. It is decrypted to
  `/run/secrets/<name>` with the owner and mode you declare, for example
  jesse `0400`.
- **Broker**: only `agent-broker` can read it, a system user that neither
  jesse nor any agent runs as. Services running as `agent-broker` use it on
  the agents' behalf: an egress proxy that adds it to requests
  ([agent-egress.md](agent-egress.md)), or the GitHub broker
  ([agent-github.md](agent-github.md)). This is the only way agents
  ever get to use a secret; it is never mounted or readable in a sandbox.

App environment variables, `secret import`'s `<app>-<profile>-<var>`
secrets, are a third, host-only case, covered in
[App environment variables](#app-environment-variables).

A secret can't be both. Evaluation fails if one name is declared as both
kinds, if two secrets share a key in the file, if a broker secret's owner,
group or mode is changed from `agent-broker:agent-broker 0400`, if a host
secret belongs to `agent-broker` or gives other users access, or if a secret's
name or path is overridden away from `/run/secrets/<name>`. sops-nix
templates aren't supported, since one could copy a broker secret into a file
someone else owns.

Nothing secret is ever committed, not even ciphertext: the repository is
public. It only names the secrets and their consumers. A flake check
(`no-committed-secrets`) fails if sops or age ciphertext, or an age private
key, is ever tracked. It recognises only those encodings: a plaintext token or
another encrypted format gets past it, and the Betterleaks scan on push
([git-push-gate.md](git-push-gate.md)) is the check for those.

`home` and `mac-vm` use it today. Another host opts in by importing
[`hosts/common/optional/secret-store.nix`](../hosts/common/optional/secret-store.nix)
for host secrets, or
[`agent-broker.nix`](../hosts/common/optional/agent-broker.nix), which adds
broker secrets and services on top.

## Where everything lives

| What | Path | Owner and mode |
| --- | --- | --- |
| Encrypted secrets | `/var/lib/secrets/secrets.yaml` | root, directory `0700` |
| Recipients (public keys) | `/var/lib/secrets/.sops.yaml` | root |
| Host decryption key, wrapped | `/var/lib/sops-nix/key.sealed` | root, `0600`, directory `0700` |
| Host decryption key, while unlocked | `/run/secrets-key/key.txt` (ramfs) | root, `0600`, directory `0700` |
| Decrypted values | `/run/secrets/<name>` (ramfs, never on disk) | broker: `agent-broker`, `0400`; host: as declared |
| App environment variables | `/run/secrets/app-env/<app>/<profile>/<VAR>` | `secrets.appEnv.owner` (jesse on `home`), `0400`, directory `0500` |
| Secrets agents may read | `/run/secrets-agents/<name>` (ramfs, mounted read-only in every agent sandbox) | `secrets.agents.owner` (jesse on `home`), `0400`, directory `0500` |
| Google login for the [Colab broker](agent-colab.md) | `/var/lib/agent-colab-login/login.json` | `jesse:agent-broker`, `0640`, directory `2750` |
| Broker sockets | `/run/agent-broker/<service>/` | `agent-broker:agent-broker-clients`, `2750` |
| Your recovery key | offline, in your password manager | you |

Each file is encrypted to two age keys:

- **The host key**, a dedicated age key that only root can read. `home` runs
  no SSH server, so it has no SSH host key to reuse. A dedicated key also
  keeps decryption separate from SSH identity, so rotating either one doesn't
  touch the other. At rest it is wrapped twice: with jesse's login password
  (scrypt and ChaCha20-Poly1305), then sealed with `systemd-creds` to this
  machine's TPM and its host credential secret. Unwrapping it needs both the
  password and this machine, so a copy of the disk or of the file alone is
  useless. See [Locked and unlocked](#locked-and-unlocked).
- **Your recovery key**, a personal age key with its own passphrase that
  never needs to be on the host. Day-to-day editing on the host decrypts with
  the host key, through `sudo`. You only need the recovery key to restore a
  backup onto a new or rebuilt machine, or to replace a host key nobody can
  unwrap any more.

## One-time setup on a host

1. On a trusted machine, create your recovery key and note its public half:

   ```sh
   nix shell 'nixpkgs#age' -c age-keygen -pq=false
   ```

   It prints a `# public key: age1…` line and an `AGE-SECRET-KEY-1…` line.
   Save the whole output in your password manager under its own passphrase,
   and don't leave it on disk anywhere agents run. Skip this step if you
   already have one: one recovery key covers every host.

2. On the host, after switching to a configuration that imports the module,
   create the host key and `.sops.yaml`:

   ```sh
   secret init age1…your-recovery-public-key…
   ```

   It asks for your sudo password, then for jesse's login password twice.
   It creates the host key, wraps it into `/var/lib/sops-nix/key.sealed`,
   leaves it unlocked until the next reboot, and prints the host's public key.
   The host needs a working TPM (`systemd-creds has-tpm2` reports `yes`); the
   key is always sealed to it. If it reports anything else, stop: that is an
   unmet requirement for the owner to resolve, not something to work around.

3. Add the first secret (see below), then back the file up.

Before this, or whenever the file or the host key is missing, switches still
succeed and nothing is deployed: the reason is logged to
`journalctl -u sops-install-secrets`, and every consumer stays stopped.
Nothing falls back to an unprotected copy. A secret that is declared but not
in the file only affects itself: everything else deploys, and only that
secret's consumers stay stopped.

These checks run at boot, on `secret apply`, and on a switch that changes the
declared secrets. If one of them finds something gone that was deployed
before, it withdraws it: a missing file or key deletes every secret from
`/run/secrets` and stops every consumer; a secret removed from the file
deletes that secret and stops its consumers only. Deleting the file or the key
on its own changes nothing until one of those runs, so run `secret apply`
afterwards.

### Moving a plain host key to a wrapped one

A host set up before login unlock has its host key unwrapped in
`/var/lib/sops-nix/key.txt`. Switching it to a configuration with
`secrets.unlock.enable` fails closed: the switch succeeds, but the store now
looks for the key in `/run/secrets-key`, finds none, and withdraws every
secret and stops every consumer until the key is wrapped. The plain key is
left where it is. `secret list` says so. Then:

```sh
secret migrate   # asks for jesse's login password twice
```

It checks that the plain key is the host recipient in `.sops.yaml` (the
first one, never the recovery key) and decrypts the file. It then wraps that
same key with the login password and the TPM and makes the wrap durable on
disk. Only after that does it unlock with the key, check it still decrypts the
file, delete the plain copy and deploy. A wrong password or any failed check
leaves the plain key in place and the secrets withdrawn.

If it is interrupted after the wrap is written, `secret list` keeps warning
while the plain key exists. Run `secret migrate` again: it asks for the
password once, checks that the existing wrap holds exactly the plain key, then
finishes. A wrap of any other key is refused, and the plain key is kept. If
the interruption came while the plain copy was being overwritten, so it is no
longer a key, `secret migrate` instead unwraps the existing wrap with your
password, checks that it is this host's recipient and decrypts the file, and
only then removes what's left of the plain copy. The key itself doesn't
change, so `.sops.yaml`, the file and its backups stay as they are. Deleting
the plain copy can't scrub it from the disk or its snapshots; if that matters,
replace the key with `secret reset-key` afterwards.

## Locked and unlocked

The secrets are locked whenever the unwrapped host key isn't in memory:

- **At boot** nothing is deployed. Every consumer, host or broker, stays
  stopped, and switches still succeed.
- **At login** on the Tohru greeter (greetd) or a text console (`login`),
  unlocking takes two PAM steps, both in `login`'s stack, which greetd runs.
  While you authenticate, a hook reads the password you typed and unwraps the
  key into a staging directory under `/run/secrets-key` that only root can read.
  Only when PAM has accepted the login, password and account checks both, and
  opens the session does a second hook move it into place and deploy the
  secrets; consumers start a moment later. A rejected login, such as an old
  password after a change, or a locked or expired account, never opens a
  session, so its staged key is discarded within a minute and nothing deploys.
  The greeter only preselects jesse, it never logs in on its own, so this
  happens only when you type the password. The hooks never affect whether the
  login succeeds or make it wait: any failure in them just leaves the secrets
  locked, they give up after 30 seconds, and while a `secret` command is working
  on the key (say a `secret rewrap` that hasn't finished) the login skips
  unlocking rather than waiting for it. A `secret` command sitting at its
  password prompt doesn't hold the key, so it doesn't get in the way. They never
  log, store or pass on the password.
- **The screen locker, `sudo` and SSH** don't unlock. SSH logins use keys,
  with no password to unwrap with.
- **Logging out** keeps the secrets unlocked until the next reboot.
  `secret lock` locks them again by hand, withdrawing every secret.
- **After a crash or power loss** the key and every decrypted value, which
  live only in ramfs, are gone; the next login unlocks again.
- **From an SSH session or a console that's already logged in**,
  `secret unlock` asks for the password and does the same.

`secrets-install` does the deploying. If it ever leaves secrets undeployed that the
file holds, `journalctl -u sops-install-secrets` says why, and
`secrets.installer = "bash";` in the host's configuration puts back the Bash version
it replaced. Starting the previous generation from the boot menu also does, without
needing a secret.

When you change jesse's password with `passwd`, a hook rewraps the key with
the new password, as long as the secrets are unlocked at the time and the new
password is confirmed in `/etc/shadow`; a change the shadow file refused
keeps the old wrap. The new wrap is written beside the old one, checked to
unwrap to the same key, and only then replaces it, so the key is never left
unwrapped on disk and a failure part-way keeps the old wrap. If the secrets
are locked at the time (say the password was changed as root before you
logged in), or rewrapping fails, the old wrap stays, logins with the new
password succeed but leave the secrets locked, and the journal
(`journalctl -t secret-unlock`) and `secret list` say a rewrap is pending.
Then:

```sh
secret rewrap   # asks for the old password if locked, then the new one twice
secret apply
```

If nobody knows the old password any more, or the TPM was reset or replaced,
replace the host key using the recovery key. `reset-key` first checks that the
recovery key decrypts the file, then builds the new key, its wrap, the new
`.sops.yaml` and the re-encrypted file in a staging directory on
`/run/secrets-key`, and checks the new key decrypts the result. Only then does
it move them into place, one file at a time, keeping the old wrap until the
last step. Those moves aren't a single atomic step, but the file stays
encrypted to the recovery key throughout, so if it is interrupted, run it
again. Keep the recovery key on `/run/secrets-key`, the root-only ramfs
that holds the host key, which is never swapped:

```sh
sudo install -m 600 /dev/stdin /run/secrets-key/recovery.txt   # paste, then Ctrl-D
secret reset-key --identity /run/secrets-key/recovery.txt     # asks for the login password
sudo rm /run/secrets-key/recovery.txt
```

## Day-to-day commands

Every `secret` command elevates with `sudo`, and those that read or change
values need the secrets unlocked. None of them prints a
value except `show`, which prints one, `edit`, which opens the decrypted
file in `$EDITOR`, and `env`, which prints an app profile's variables.
`env` and `run` don't use `sudo`: they read the deployed files as their owner.

```sh
secret list                            # names, kinds, in the file, deployed
secret add github-token                # prompts twice, without echo
secret add gh-app-key --file key.pem
printf %s "$value" | secret add name   # or read from stdin
secret rotate github-token
secret remove github-token
secret show github-token               # prints this value
secret edit                            # shows every value
secret apply                           # deploy the file's current values now
secret unlock                          # unlock without logging in again
secret lock                            # withdraw everything until the next unlock
secret rewrap                          # rewrap the host key with a new login password
secret import social-hub dev .env      # an app profile's variables, from a dotenv file
secret env social-hub prod             # print them as dotenv
secret run social-hub dev -- npm run dev
```

Editing the encrypted file doesn't change the system configuration, so a
switch doesn't redeploy it. `secret apply` decrypts it into
`/run/secrets` straight away, restarts the services that use a changed
secret, and starts any that were waiting for one. Unlocking at login deploys
it too.

### Reading a value

`secret show <name>` prints one secret from the encrypted file, of either
kind, deployed or not, and prints exactly its bytes, so
`token=$(secret show github-token)` and pipes get the stored value. On a
terminal it adds a newline and warns on stderr that the value may stay in
your scrollback. It needs the secrets unlocked, reads nothing from
`/run/secrets` and writes nothing to disk.

### Adding a secret

1. `secret add <name>` (letters, digits, `-` and `_`).
2. Declare it in the host configuration with its consumer kind. For a host
   user or service:

   ```nix
   secrets.host.venice-api-key = {
     owner = "jesse";
     mode = "0400";                         # the default
     restartUnits = [ "some.service" ];     # optional
   };
   ```

   Its path is `config.secrets.host.venice-api-key.path`, and Home Manager
   reads it as `osConfig.secrets.host.venice-api-key.path`. For a secret only
   agent-broker uses:

   ```nix
   agentBroker.secrets.github-token.inject = {
     hosts = [ "api.github.com" ];
     header = "Authorization";
     format = "Bearer {}";
   };
   ```

   `inject` says how the egress proxy adds it to requests; leave it out for
   secrets a broker service reads itself.

3. Commit the declaration and have Tohru switch; then run `secret apply`. The
   order doesn't matter: a declared secret that isn't in the file yet just
   stays undeployed until you add it and apply.
4. Back the file up.

### SSH keys at login

On `home`, login loads private keys from `~/.ssh` into the SSH agent. Keys
with a passphrase load when their secret is deployed. Keys without a
passphrase load at login. Each encrypted private key stays encrypted on disk.
Auto-loaded keys have a 52-week lifetime, effectively for the session.
Manually added keys have a 24-hour default lifetime.

Declare each passphrase as
`secrets.host.ssh-passphrase-<keyfile>.owner = "jesse"` in
[`hosts/home/configuration.nix`](../hosts/home/configuration.nix). Use the
private key's filename, such as `github2`. If the filename starts with `sha256-`
or contains any character outside `A-Z`, `a-z`, `0-9`, `_`, and `-`, replace the
filename in the secret name with `sha256-` followed by its SHA-256 hex digest.
For example, get the digest of `work.key` with
`printf '%s' work.key | sha256sum`.

On `home`, run `secret unlock` first if the store is locked. Run `secret add`
with the declared secret name and enter that key's current passphrase at
both hidden prompts. After the declaration is active, apply and check the
agent's keys. The commands for `github2` are below.

```sh
secret add ssh-passphrase-github2
secret apply
ssh-add -l
```

If you previously added `github2-passphrase`, enter the same passphrase when
adding `ssh-passphrase-github2`. After verifying the key loaded, run
`secret remove github2-passphrase` and `secret apply` to remove the old entry.

If an encrypted key fails to load, check its journal. For `github2`, run
`journalctl --user -u ssh-key-login@github2.service`. To correct a passphrase,
run `secret rotate` with its secret name and enter the correct value at the
hidden prompts. Deploy it and rearm that key's watcher. Use the secret name
without `ssh-passphrase-` as the unit instance.

```sh
secret apply
systemctl --user reset-failed ssh-key-login@github2.path ssh-key-login@github2.service
systemctl --user start ssh-key-login@github2.path
```

`secret lock` withdraws the passphrase. Run `ssh-add -d ~/.ssh/github2` if you
also want to remove that key from the running agent.

### The Venice API key

`home` declares `secrets.host.venice-api-key` for jesse, and plain `opencode`
reads it from `/run/secrets/venice-api-key` for its Venice models. Until it is
deployed, OpenCode still starts, and Venice requests fail with `VENICE_API_KEY
is not set`. To add or replace it:

```sh
secret add venice-api-key      # or rotate, to replace it; prompts without echo
secret apply
```

Then pick a Venice model in OpenCode's `/models`; the `Venice E2EE` provider's
are [encrypted end to end](venice-e2ee.md). OpenCode reads the key when
it loads its config, so after adding or rotating it, run `opencode service
restart` and reopen any running OpenCode.

OpenCode in an agent sandbox never sees that key. It gets the host's
`~/.config/opencode` read-only, and the image's `/etc/opencode/opencode.json`,
which outranks it, swaps the key for a placeholder. The egress proxy replaces
the `Authorization` header on requests to `api.venice.ai` with a separate broker
secret, `agentBroker.secrets.venice-api-key-agent`, so the two keys can be
rotated and revoked separately. To add or replace it:

```sh
secret add venice-api-key-agent   # or rotate; prompts without echo
secret apply
```

Use a separate Venice key for it, so revoking the agents' key leaves yours
working. Until the egress proxy runs, sandboxed Venice requests go out with the
placeholder and Venice refuses them as unauthenticated; with the proxy running
but the secret missing, the proxy answers them itself with a missing-secret
error. Local Qwen through `qwen-opencode` and everything else keeps working
either way.

### The Fastmail API tokens

`home` declares two Fastmail API tokens, split like Venice's keys so each can
be rotated and revoked on its own:

- `secrets.host.fastmail-token`, owned by jesse at
  `/run/secrets/fastmail-token`, for host programs, which send it as
  `Authorization: Bearer <token>`.
- `agentBroker.secrets.fastmail-token-agent`, which only the
  [mail broker](agent-mail.md) reads. The egress proxy doesn't inject it:
  a raw token in a sandbox could read the whole account and send as anyone.

The broker also reads `agentBroker.secrets.fastmail-domain-agent`, the agents'
mail domain on one line, which stays out of the public repository.

Create each token in Fastmail's settings with only the scopes it needs (the
agents' token needs mail and submission), then:

```sh
secret add fastmail-token         # or rotate; prompts without echo
secret add fastmail-token-agent
secret add fastmail-domain-agent  # the bare domain, such as example.com
secret apply
```

Until both broker secrets are deployed, `agent-broker-mail` stays stopped and
`agent-mail` reports that the broker isn't running.

### The fal key

`agentBroker.secrets.fal-api-key-agent` is the fal.ai key the
[fal broker](agent-fal.md) reads. No host program or sandbox sees it:

```sh
secret add fal-api-key-agent   # or --file with a file holding only the key; or rotate
secret apply
```

Until it is deployed, `agent-broker-fal` stays stopped and `fal` reports that the
broker isn't there.

### Google Drive

`home` mounts Google Drive at `/mnt/gdrive` from three host secrets owned by
the `gdrive` system user: `gdrive-client-id`, `gdrive-client-secret` and
`gdrive-token`. The mount stays down until all three are deployed and stops
when one is withdrawn or the secrets are locked. `gdrive-signin` adds or
replaces the token straight from Google's approval, without it touching a
file. Setup, daily behaviour and limits are in [gdrive.md](gdrive.md).

### Rotating a secret

1. Create the new credential at the provider, leaving the old one valid.
2. `secret rotate <name>`, then `secret apply`. Services that use
   it restart with the new value.
3. Check the consumer works with it (`systemctl status <service>`, its
   journal, a request through the proxy, or the tool that reads it).
4. Revoke the old credential at the provider. Until you do, anyone who copied
   it can still use it.
5. Back the file up.

If a value may have leaked, revoke it first and accept the downtime.

### Removing a secret

1. Remove its `secrets.host.<name>` or `agentBroker.secrets.<name>`
   declaration and every consumer's reference to it; commit and switch.
2. `secret remove <name>`, then `secret apply`.
3. Revoke it at the provider, and back the file up.

Removing it from the file first also works: it is withdrawn on the next
apply, and `secret list` shows it as declared but not in the file until the
declaration is gone too.

## App environment variables

An app repository with no `.env` of its own can take its development and
production variables from the secrets file. Each variable is a secret named
`<app>-<profile>-<var>` in lowercase kebab-case, such as
`social-hub-dev-database-url` or `social-hub-prod-api-token`, and the rest of
the name becomes the variable's name in `UPPER_SNAKE_CASE`: `database-url` is
`DATABASE_URL`. App and profile names use lowercase letters, digits and single
hyphens. Two app profiles whose prefixes overlap, such as `foo-bar dev` and
`foo bar-dev`, can't both be registered.

A secret is one of a profile's variables only if `secret import` or
`secret add --env` made it one: they record each member, and its variable
name, in the reserved `app-env` key of the encrypted file, so backups carry
it. A name that merely looks like an app variable, such as a broker secret
you haven't declared yet, is never deployed to jesse. A declared host or
broker secret always keeps its own kind. Members deploy only on hosts that
set `secrets.appEnv.owner` (`"jesse"` on `home`). A new app needs no
configuration change or switch.

### Moving an app's `.env` in

```sh
cd ~/projects/social-hub
secret import social-hub dev .env
secret import social-hub prod .env.production
secret apply
secret backup /mnt/media3/backups/secrets
```

`import` reads `NAME=value` lines, with optional `export`, `#` comments, and
single- or double-quoted values (double quotes understand `\n`, `\t`, `\"` and
`\\`). `${VAR}` references are stored literally. Every name must be
`UPPER_SNAKE_CASE` starting with a letter, so that it maps to one secret name
and back.

If an app's variables repeat its own name, such as social-hub's
`SOCIAL_HUB_ENCRYPTION_KEY`, `--var-prefix SOCIAL_HUB_` stores those as
`social-hub-prod-encryption-key` rather than
`social-hub-prod-social-hub-encryption-key`. The registry remembers the full
name, so `env` and `run` give `SOCIAL_HUB_ENCRYPTION_KEY` back, while variables
without the prefix, such as `DATABASE_URL`, are stored and given as usual.
Without the flag nothing is stripped. A variable that would share its secret
name or its env name with another in the profile is refused. A bad line, a
repeated name, a multi-line value or a name that is already in the file stops
the import before anything is written; errors name the line and variable, never
the value. `--replace` overwrites names already in the file, and `-` reads the
file from stdin. Add a multi-line value on its own with
`secret add social-hub-dev-<var> --file PATH`.

To add one variable later, prompting for its value without echo:

```sh
secret add social-hub-dev-stripe-key --env social-hub dev   # STRIPE_KEY
secret apply
```

`--env` refuses a rest that has no env name, such as `2fa-key`. Change a
member with `secret rotate <name>`, and `secret remove <name>` also drops it
from the registry. A plain `secret add` or `secret edit` never makes a
variable. `secret list` shows members as kind `env`, and a member it can't
deploy as `invalid`, with the reason in `journalctl -u sops-install-secrets`.

Once `secret run` works, delete the repository's `.env` files and make sure
they were never committed. While `./.env` exists, `secret run` adds nothing.

### Running the app

```sh
secret run social-hub dev -- npm run dev
```

`run` adds the profile's variables to the command's environment and `exec`s
it. Variables already set in your environment win, so
`PORT=4000 secret run social-hub dev -- npm run dev` overrides one for a run.
If the working directory has a `.env`, `run` adds nothing and says so on
stderr (`--quiet` silences that), so a repository with its own `.env` behaves
as it does without `secret`. Values travel through the environment, never the
command line. With the secrets locked, or nothing deployed for the profile, it
fails and says which.

### Shipping a production env file

`secret env social-hub prod` prints the profile's variables as dotenv on stdout
and nothing else, ready for a file or a pipe. Every value is printed so that
Node's `dotenv`, python-dotenv and Docker Compose's `env_file` all read it back
byte for byte: made only of letters, digits and `_./:@%+,=-`, it prints bare;
otherwise it is single-quoted, which all three read literally, `$` and newlines
included; a value holding a single quote is double-quoted, as long as it has no
`"`, `$` or newline. A value holding a backslash, which Compose and
python-dotenv read as an escape even in single quotes, or one that fits none of
these, has no quoting all three agree on, so `env` fails, naming the variable
and printing nothing. `secret run` passes any value unchanged. A deploy script streams
it to the server, so the plaintext exists only in the script's memory, the pipe
and the server's file, never in git or a local file:

```sh
prod_env=$(secret env social-hub prod) || exit 1
printf '%s\n' "$prod_env" |
  ssh deploy@server 'umask 077 && cat >/srv/social-hub/.env.new && mv /srv/social-hub/.env.new /srv/social-hub/.env'
```

`secret env` fails, printing nothing, while the secrets are locked, so the
script reads it first rather than piping it straight to `ssh`, which would
install an empty file. The `umask` makes the remote file `0600`, and the `mv`
replaces the old one in one step, so a failed copy never leaves half a file
in use. Since `env` runs as jesse without `sudo`, it works from any script you
run; it needs a logged-in, unlocked session on the host.

### Who can read them

The files belong to `secrets.appEnv.owner` with mode `0400`, in a `0500`
directory only it can list. The directories above it are `root:keys` `0751`,
so other users can't list which apps exist. Like every host secret, anything
running as jesse on the host can read them, including an agent run outside
the sandbox. Sandboxed agents can't: the sandbox never mounts `/run/secrets`
(enforced by the `agent-sandbox-no-secret-mounts` check), so neither the files
nor `secret env` reach them there. Locking, or losing the file or key,
withdraws them with every other secret.

## Backup and restore

The encrypted file is useless without the host key or your recovery key, so
a copy of it is safe on private storage. Losing it means re-adding every
secret, so back it up after every change:

```sh
mkdir -p /mnt/media3/backups/secrets
secret backup /mnt/media3/backups/secrets
```

This copies `secrets-<host>-<time>.yaml` and the matching `.sops.yaml`
without overwriting earlier copies. Keep backups out of `/mnt/media`, `/mnt/media3/agent`
and `/mnt/media3/agent-sandbox`, which sandboxes mount (the first read-only),
and out of every git repository. If the share squashes root, back up to a local directory and copy
it there as jesse: the copy is ciphertext, so jesse being able to read it is
fine. The host key isn't backed up: if it's lost, restore with your recovery
key.

To restore onto a new or rebuilt host:

1. Switch it to a configuration that imports the module, then run
   `secret init age1…your-recovery-public-key…`.
2. Put your recovery key in a root-only file on the `/run/secrets-key`
   ramfs, use it, then delete it:

   ```sh
   sudo install -m 600 /dev/stdin /run/secrets-key/recovery.txt   # paste, then Ctrl-D
   secret restore /mnt/media3/backups/secrets/secrets-home-….yaml \
     --identity /run/secrets-key/recovery.txt
   sudo rm /run/secrets-key/recovery.txt
   secret apply
   ```

   `restore` re-encrypts the copy to this host's key and your recovery key,
   and keeps any existing file as `secrets.yaml.<time>.bak`.

## Adding a machine or a key

Each host has its own file, encrypted to its own key and your recovery key,
holding only what that host needs. For a new machine, run the one-time setup
there, then add its secrets, or restore another host's backup and remove what
it doesn't need.

To add another recipient, such as a second recovery key:

```sh
secret recipient-add age1…
```

It updates `.sops.yaml` and re-encrypts the file. To drop a recipient, edit
`.sops.yaml` with `sudoedit /var/lib/secrets/.sops.yaml`, then run
`secret rekey`. Dropping a key stops it from decrypting future versions;
any copy it could decrypt before stays readable to it, so rotate the secrets
if the key was compromised.

To replace the host key, for example because it may have leaked, use
`secret reset-key` with your recovery key, as in
[Locked and unlocked](#locked-and-unlocked), then rotate the secrets it could
decrypt.

### Post-quantum keys

Every key here is a classic X25519 age key (`age1…`), made with
`age-keygen -pq=false`, and `secret` refuses any other recipient. age 1.4 makes
post-quantum hybrid keys (`age1pq1…`, about 2,000 characters) by default, and
sops 3.13 and sops-nix decrypt with them, but they aren't used yet:

- age itself refuses to mix post-quantum and classic recipients in one file.
  sops doesn't: it wraps the data key for each recipient separately, so a file
  with one classic recipient left is only as strong as that recipient. The
  host key, every recovery key and the agent vault's own identity therefore
  have to move together.
- `secret`'s recipient check, the agent vault's host-recipient check and the
  `-pq=false` in every key it generates accept only classic keys, and there is
  no check yet that refuses a mix.

Moving takes a change that accepts `age1pq1…` recipients, refuses any file
whose recipients aren't all one kind, and generates post-quantum host and vault
keys. Then, on every host: a new post-quantum recovery key, `secret reset-key`,
a `secret rekey` that drops the old recovery key, and
`sops rotate -i /var/lib/secrets/secrets.yaml`, which replaces the data key,
since a rekey only rewraps the old one for the new recipients.

None of that protects what was already encrypted to X25519. Anyone who keeps a
classic copy of a file, from git history, a backup or a copied disk, can read
the values it held once X25519 is broken. Rotate every long-lived value after
the move, at the service that issued it, as in
[Rotating a secret](#rotating-a-secret); until then the old copies stay open to
harvest-now attacks.

## How consumers use secrets

A host secret is a plain file: point the tool or service at its `path`, and
list services that read it in `restartUnits`. Each of those services gets an
ordering after `sops-install-secrets` and a condition on the path of every
secret that names it, so it starts only once all of them are deployed,
restarts when one changes, stops when one is withdrawn, and stays stopped
through `secret apply` until it is back. Its owner can
read it, so anything running as that owner can too, including agents on the
host as jesse for jesse-owned secrets.

A broker service is declared with `agentBroker.services.<name>`. It runs as
`agent-broker`, hardened: `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`,
`PrivateDevices`, `NoNewPrivileges`, no capabilities, and a
`@system-service` syscall filter without `@privileged` and `@resources`.
`serviceConfig` overrides any of these for a service that needs it.

```nix
agentBroker.services.proxy = {
  description = "Egress proxy for agent sandboxes";
  secrets = [ "github-token" ];
  script = ''
    exec my-proxy --listen "$AGENT_BROKER_SOCKET_DIR/proxy.sock" \
      --token-file ${config.agentBroker.secrets.github-token.path}
  '';
};
```

- It only starts once all of its `secrets` are deployed, and restarts when
  one of them changes, so a missing secret leaves it stopped.
- It reads values from `config.agentBroker.secrets.<name>.path`. The
  `inject` settings are in `config.agentBroker.secrets.<name>.inject`, and in
  `/etc/secrets/config.json` (never the values) for the proxy to read.
- Its sockets go in `$AGENT_BROKER_SOCKET_DIR`, `/run/agent-broker/<name>`.
  The directory is owned by `agent-broker`, with group `agent-broker-clients`
  and the setgid bit, so sockets created there belong to that group; the
  service's `0007` umask makes them group-writable, which is what connecting
  needs. Members of the group, `agentBroker.clients` (jesse on `home`), can
  connect but can't create, rename or remove files there. Everything else the
  service writes is `agent-broker`'s own. Its private runtime directory is
  `/run/agent-broker-<name>`, mode `0700`.
- Sandbox containers get the socket directory through a bind mount and the
  group through `docker run --group-add`, which dockerd applies whatever
  groups the launching session has.

## Secrets agents may read

Every secret is kept from agent sandboxes unless you opt it in. On a host that
sets `secrets.agents.owner` (`"jesse"` on `home`), an opted-in secret is also
decrypted to `/run/secrets-agents/<name>`, which every agent sandbox mounts
read-only at the same path:

```sh
secret add soulseek-password --allow-agents   # a new secret, mirrored on the next apply
secret allow-agents soulseek-username         # an existing one, mirrored at once
secret deny-agents soulseek-username          # deletes the copy at once
secret apply
```

`secret list` shows `yes` under AGENTS for an opted-in secret, and `?` while
the store is locked. The list of names lives in the reserved `agent-access`
key of the encrypted file, so backups carry it. `secret apply` and
`secret unlock` write exactly the opted-in secrets that are in the file and
delete anything else in the directory, links included; `secret lock` and a
withdrawal empty it, and `secret remove` deletes the secret's copy and its
opt-in. The directory is a ramfs that exists even while it is empty, so a
sandbox mount never fails, and nothing replaces it, so running sandboxes see
changes at once. An opted-in secret is readable by every sandbox and by every
agent on the host as jesse, so opt in only what you would hand to an agent.

## What agents can and can't see

**Sandboxed agents** see none of these values, of either kind, nor any app
environment variable, apart from the secrets you opted in, under
`/run/secrets-agents`. The launcher
never mounts `/run/secrets`, `/var/lib/secrets` or `/var/lib/sops-nix`, and the
`agent-sandbox-no-secret-mounts` flake check fails if its source ever names
those paths or binds all of `/run` or `/var`. That check reads the launcher's
source for known patterns; it doesn't prove what a running container can
reach, so a mount built some other way would get past it. With the egress
proxy ([agent-egress.md](agent-egress.md)), a sandbox sees only placeholders
and broker sockets: a request to a bound host gets its header added on the
way out, and the value never enters the container.

**Agents on the host, running as jesse,** can read host secrets owned by
jesse, since they are jesse's by design, but not broker secrets:

- Broker secrets are `agent-broker`'s, mode `0400`, inside sops-nix's
  `root:keys` directory, and jesse is in neither `agent-broker` nor `keys`. A
  NixOS assertion keeps every user but `agent-broker` out of both groups.
- The encrypted file and the wrapped and unwrapped host key are root's, in
  `0700` directories. The unwrapped key and decrypted values live on ramfs,
  which the kernel never swaps. `secret-unlock` locks its memory
  (`mlockall`) and clears its password and key buffers after use, but
  `secret`'s other commands run `sops` and `age`, which don't lock theirs,
  so a value they handle can reach swap if the host has it. `home` currently
  has a 32 GiB unencrypted `/swapfile`, so that gap is open there; whether to
  encrypt or drop it is Jesse's call. The password itself also passes through
  the greeter, `login` and PAM before the helper sees it, and none of those
  lock their memory, so nothing here keeps it out of swap end to end.
- jesse can't `ptrace` or read the environment of `agent-broker`'s processes.
- `secret` needs jesse's sudo password.
- Your recovery key isn't on the host. If you ever put it on disk as jesse,
  any host agent can read it and decrypt every backup, so keep it in your
  password manager and use it only through a root-only file on
  `/run/secrets-key`, as in the restore steps.

This holds only against agents that can't become root. Some things give jesse
root, and through it everything above, so none of this isolates the secrets
from an adversarial agent on the host that uses them:

- **The `docker` group.** It is root-equivalent (`docker run -v /:/host`),
  and you chose to keep it. Any agent on the host as jesse can use it.
- **The `host-switch` service.** It activates the head of GitHub `main` as root
  without a password, so whoever can land there runs code as root
  ([host-switch.md](host-switch.md)).
- **jesse's sudo password**, for anyone who has it. It is also the login
  password that unwraps the host key, so it guards both; anything that can
  capture it as you type it, such as a malicious program in your desktop
  session, can unwrap the key on this machine.

Broker services also must not log values: jesse can read the system journal.

## Candidates to move here

These secrets are readable by jesse today, so host agents can read them. None
has been moved yet. Agents use them, so each moves as a broker secret.

| Secret | Today | Moving it |
| --- | --- | --- |
| Hugging Face token | `~/.config/local-models/hf-token`, read by the `local-models-sync` user service through `LoadCredential` | `secret add hf-token`, declare it with `inject.hosts = [ "huggingface.co" ]` and let the sync's downloads go through the egress proxy, or run the sync as a broker service writing to the model store. Then delete the home copy and revoke the old token, which also leaked into old transcripts. |
| discord-context token | `~/.config/discord-context/token`, read by the `discord-context` user service through `LoadCredential` | Run the MCP server as an `agentBroker.services` unit reading `/run/secrets/discord-context-token`, keeping its loopback port. Then delete the home copy and reset the bot token. |
| Tohru's Anthropic API key | `~/.config/tohru/anthropic-key` or `ANTHROPIC_API_KEY` | Bind it to `api.anthropic.com` with `inject` (`header = "x-api-key"`, `format = "{}"`) and point Tohru's quick voice at the proxy, so Tohru holds a placeholder. Then rotate the key. |
| Tohru's Discord token | `~/.config/tohru/discord-token` | Same as the Anthropic key, bound to `discord.com`, if Tohru's Discord client can use a proxy; otherwise keep it until Tohru gains a broker socket. |
| last30days API keys | `~/.config/last30days/.env`, mounted into sandboxes when present | `inject` per API host, then stop mounting the `.env`. |

For each, add the value with `secret add`, declare it, switch and
`apply`, check the consumer works, then delete the old file and rotate the
credential, since its old value was readable by agents.

## Agent website accounts

Each configured bot has its own entries and a persistent browser profile. The
broker generates passwords and keeps credential values in
`/var/lib/agent-broker-vault/agents.yaml`. Only the vault service writes this
SOPS file. The host age key and a vault-only identity can decrypt it. The host's
primary SOPS file stays under its existing permissions.

### Authorize an account

Grant one account creation for a bot and an exact HTTPS origin. The following
grant expires after 900 seconds or one creation, whichever comes first.

```sh
secret agent-vault grant kanna https://example.com 900 1
secret agent-vault grant-list
secret agent-vault grant-revoke kanna https://example.com
```

The bot uses `agent-vault create` to consume the grant. The entry can be used
after the grant expires. The browser fills values only in the entry's exact
origin. A different login subdomain needs its own entry and grant. Browser
connections use public IPv4 HTTPS on port 443.

### Manage entries and help with a sign-in

```sh
secret agent-vault list
secret agent-vault show kanna example
secret agent-vault export /root/agent-accounts.json
secret agent-vault remove kanna example
secret agent-vault audit
agent-vault-view kanna
```

`show` prints plaintext to the terminal. `export` writes plaintext to a new
root-owned file with mode `0600`. Keep the export outside repositories. Removing
an entry deletes its vault credentials. Close or revoke the website account on
the website itself.

Run the viewer on the host desktop after the bot opens its browser. The viewer
connects to a host-only Unix socket and can take over a CAPTCHA in the bot's own
session. The profile and the display socket stay outside bot sandboxes.

### Access boundaries

Each sandboxed bot can use its own entry names and metadata. Sandboxed workers
receive no vault socket. The broker API gives sandboxed agents no direct way to
read credential values, browser cookies, or profile files. Jesse, root, and
each entry's approved origin are trusted. A website can display a credential it
receives or a TOTP setup code it generates. The broker masks password inputs and
known credential fields where possible.

Tohru and Chad run on the host as Jesse and can reach owner commands. For those
bots the vault provides a common policy and an audit trail. Host privileges
give them access outside the broker.
