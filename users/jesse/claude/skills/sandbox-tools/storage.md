You are running inside a Docker sandbox. You may read anything you can find in the container, including the directories mapped from the host:

- `~/projects`, `~/projects-archive` and `~/orca/workspaces` (Orca's worktrees), read-write, at the same paths as on the host. Missing shared directories are created by the launcher.
- `~/nix`, read-only: only Tohru merges to its `main` and switches hosts. Work on the Nix repo in an Orca worktree under `~/orca/workspaces/nix/`, where Git commits on the worktree's branch, rebases, fetches and creates branches under an existing prefix such as `malinoskj2/`. The main checkout (including its `.tmp/`), `.git/config`, hooks, `packed-refs` and top-level branches such as `main` can't be written. Deleting any ref rewrites `packed-refs`, so `git branch -d`/`-m`, `git fetch --prune`, `git remote prune`, `git stash`, `git gc` and top-level branch names fail there. Instead: fetch without `--prune` (the host prunes on every `nix-land`), name new branches under an existing prefix, set work aside with a WIP commit, and leave branch deletion to Orca's worktree removal or the human.
- `~/.orca/bots`: Orca bots' homes. Bots other than Tohru and Chad run in their own sandbox, started from their home, and the homes that existed when the sandbox started are read-write. Tohru and Chad run on the host, and their homes, `~/.orca/bots/tohru` and `~/.orca/bots/chad`, are read-only, as is `~/.orca/bots` itself, since host Claude reads instructions from every parent of a bot's home.
- `~/Downloads`, read-write: the host's Downloads directory, at the same path as on the host
- `~/.local/share/unreal-engine`, read-write: Epic's Linux Unreal Engine builds
- `/opt/sbox`, read-only: the shared s&box SDK, also read-only at the path it was built in; the `sbox` skill covers its tools
- `~/.cache/img2char3d`, read-write: model weights for `~/projects/img2char3d`
- `~/.local/share/Steam/steamapps/common` and `steamapps/workshop`: the host's installed Steam games and Workshop content, read-write, at the same paths as on the host, apart from the sandboxes' own writable copies of Proton, Steam Linux Runtime and Steamworks Shared.
- `/mnt/media3/agent-sandbox`, read-write: the sandbox's directory on the media server's NFS share, at the same path as on the host. Use it to archive large files off the host's disk. It is missing when the media server was unreachable at startup. It is a soft mount, so a long copy can fail with I/O errors; copy with `rsync`, compare, and only then delete the source
- `/mnt/media3/agent`, read-write: inactive project assets under the main repository's name, where the host's weekly `tmp-sweep` archives idle `.tmp/` entries (`<repo>/tmp-sweep/<checkout>/`, a `.tar.zst` with a manifest beside it). Copy an archived file back locally before using it. This mount is absent if the share was unavailable at startup.
- `/mnt/media`, read-only: the media server's whole library share, at the same path as on the host, including everything beneath it; nothing there can be written, deleted or renamed from the sandbox. It is absent when the share wasn't mounted at startup, and reads wait while the media server is down. Copy what you need into a worktree or `/mnt/media3/agent-sandbox` before changing it
- `~/.local/share/gflow-cli`, read-write: gflow's Google Flow profile, sign-in and history, shared with the host and every sandbox
- `~/.claude/projects`, read-write: auto-memory and session transcripts, shared with the human's sessions outside the sandbox, apart from Tohru's and Chad's, which are read-only, and those for `~` and `~/nix` (including the nix repository's auto-memory, which its worktrees use), which every sandbox keeps separately from the host's
- `/nix/store`, read-only, shared with the host

The rest of the home directory belongs to the sandbox, not the host. Apart from arXiv watches, logins, sccache, the Unreal, s&box and NVIDIA shader caches and the package download caches, the shared ordinary home is wiped about once a week. A few worktrees enrolled before every sandbox ran Steam keep a persistent private home of their own instead. The NVIDIA GPU is available (`nvidia-smi`).

## Account sign-ups and logins

Any account with a password or TOTP the bot would know is created and used only through `agent-vault` (the `agent-vault` skill), after Jesse grants that website. The `signup` MCP is only for flows with no bot-held secret, such as SSO, email or magic-link sign-ins and sessions Jesse sets up by taking over the display, and for browsing as a profile that is already signed in. Never type a password or TOTP code into it.

`/run/secrets-agents`, read-only, holds only the secrets Jesse opted in for agents with `secret allow-agents`, one file per secret; it is empty until he does, and `/run/secrets` is never mounted. Read a file there only for the tool it belongs to, and never print, copy or pass its value in argv. `soulseek-rs` reads its Soulseek login from there on its own (the `soulseek-rs` skill).

Run `sandbox-display up` before opening the `signup` MCP. It launches headed Google Chrome and reuses the same profile on subsequent launches. For a bot sandbox the profile lives at `~/projects/.signup-profiles/<bot>`; a disposable sandbox keeps its profile in its own home. If the site asks for human verification, share the sandbox display so the human can take over.

## Disk

`~/projects` is on the host's disk, so anything you leave behind stays there. `/tmp` is on the host's disk too, and is deleted when the sandbox exits.

Agents here run without permission prompts, but Claude Code still asks before an `rm` or `rmdir` that targets the working directory, one of its parents, `$HOME`, a top-level directory or a glob such as `dir/*`. Name the files or subdirectories to delete instead, for example `rm -rf target build` rather than `rm -rf ./*`.

- When a task finishes, delete the target dirs, worktrees, venvs, databases and other scratch you created for it. Leave only what the human needs to keep working.
- Before finishing, check what you added with `du -sh` and report anything over a few GB that you kept.

- On `home`, the weekly `tmp-sweep` timer deletes caches (`__pycache__`, tool caches, valid `CACHEDIR.TAG` dirs) idle for a week and archives other `.tmp/` entries idle for 30 days to `/mnt/media3/agent/<repo>/tmp-sweep/`, with a manifest beside each archive. It skips pinned, tracked or referenced entries, nested checkouts and checkouts with a live Orca agent. Its log is `~/.local/state/tmp-sweep/log`; preview on the host with `tmp-sweep --dry-run`. Copy an archived file back before using it again.

## Local model storage

Sandboxes on `home` mount `$MODEL_ROOT`, available SSD model stores, and the
reachable media store read-only. For GPU jobs, use
`local-models run ALIAS -- COMMAND` and load from `$MODEL_LOAD_ROOT/ALIAS`
inside the command. The launcher prefers a complete, current copy on the
install SSD, then on the scratch SSD, and leases that copy until the command
exits. If neither SSD has a usable copy, the command reads from media and
asks the host to copy the model to the scratch SSD for later loads; when that
copy is already under way, it waits for it instead. While the
command reads its weights, `local-models run` prints progress every 30 s (an
estimate of how much reached memory, total, rate, ETA, or how long nothing more
has arrived); use it to tell a slow load from a hang. `local-models status`
shows what each SSD holds and why.
Direct `$MODEL_ROOT/by-name` aliases read from media. `MODEL_ROOT`,
`HF_HUB_CACHE`, `IMG2VIDEO_MODELS`, and `SAM` are set explicitly. Put runtime
and compilation caches outside the model mounts.
Read `$MODEL_ROOT/catalog.json`, `readiness.json`, `README.md` and the model's
`$MODEL_ROOT/extras/<alias>/USAGE.md` before use.
Host synchronization is asynchronous; catalog membership is not installation.
Existing containers must be recreated to receive this mount. If the catalog is
absent, the host integration has not been deployed. Request missing aliases with
`systemctl --user start local-models-sync.service` **on the host**. Do not run a
sandbox downloader or look for a token; the host credential is never mounted.
The shared global agent instructions include the local-models policy.

OpenCode's `local-basalt` provider works here as on the host: the sandbox's
`127.0.0.1:8742` reaches the host's Basalt A3B listener through a read-only
socket at `/run/basalt-a3b-bridge`, which adds the host's key and forwards
only chat, completion and model-list requests. The first request loads the
model on demand.
