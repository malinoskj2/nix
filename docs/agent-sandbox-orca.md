# Orca terminals in an agent sandbox

On `home`, the Nix-built Orca configures the Claude, Codex,
Antigravity, OpenCode and Grok launch buttons to use a sandbox command. Linux launches use `agent-sandbox-exec`.
On Darwin execution hosts, the command searches `PATH` in order and invokes
the first executable file matching `sandbox-*`, passing the harness name
(`claude`, `codex` or `antigravity`) followed by Orca's launch
arguments. Matches
within a PATH directory follow shell glob order. If no matching executable
exists, the launch fails with an error. Restart Orca after rebuilding to
load these overrides.

Native Chat sessions show a box icon and **Sandbox** label on their chat tab,
worktree agent row and dashboard row when their recorded launch used the declared
sandbox command. This labels the session's launch route, independently of its
permission mode and the workspace's host. It is not a container health indicator.
The launch choice is saved on reservation and retained across reconnects and
operation replays; a new owner records its new launch choice. Older sessions with
no launch provenance stay unlabelled until their next launch or resume after
rebuilding and restarting Orca. Terminal sessions use their existing live container
reports instead.

From a repository or a local Orca worktree, launch an agent with:

```sh
agent-sandbox-exec codex
agent-sandbox-exec claude
agent-sandbox-exec antigravity   # or agy
agent-sandbox-exec grok
```

The sandbox name is derived from the Git repository name: `j2bar` becomes
`sandbox-j2bar`. This works from subdirectories, and linked worktrees use the
main repository's name. Run the command inside a Git repository, or in an
Orca bot's home: a bot in `~/.orca/bots/elma` runs in `sandbox-bot-elma`, for
every agent and probe, with its home writable and the same project mounts as
any other sandbox. Bot homes are recognized by their resolved path, so a
symlink into one works and a symlink out of one is refused. Orca's resumes of
a bot's sessions go back to its sandbox whatever account Orca selected. Only
the bots listed in `pkgs/sandbox/agent-sandbox/host-bots.nix`, Tohru and Chad, run and
resume on the host, and their homes are read-only in every sandbox and refused
to `sandbox-runner`. The Zsh
alias also lets you use `sandbox codex`, for example.

Sandboxes start without their headless displays. `agent-sandbox-exec --display
claude` (or `sandbox --display claude`) brings up sway and the nested Hyprland
at startup; otherwise agents start them with `sandbox-display up` when a task
needs one.

## Steam

Every sandbox the launcher starts on `home` runs Steam: Orca workers, chats,
bot homes and `sandbox <agent>` alike, for Claude, Codex, Antigravity, OpenCode
and Grok. The work VM's sandboxes and `sandbox-runner`'s disposable siblings
don't run Steam.

Steam mode permits unprivileged user namespaces by disabling Docker seccomp and
system path masking. Each launch gets a dedicated Docker bridge with direct
network access and host-loopback VNC ports. It can connect to internet and LAN
destinations reachable from the bridge over TCP or UDP, subject to host firewall
rules, and those connections bypass the agent proxy's filtering and audit. The
proxy, the fal broker and bots' broker sockets are still there for the tools that
use them ([Agent sandbox egress](agent-egress.md#steam-sandboxes)). The
container drops all capabilities, uses `no-new-privileges`, and keeps its own
PID and mount namespaces.

Install the game, Proton Hotfix, and Proton Experimental in host Steam first.
The launcher seeds empty sandbox Proton and runtime directories from installed
host tools. Every sandbox mounts the host's game library, `steamapps/common`,
read-write, and its Workshop content, `steamapps/workshop`, too when it exists,
so an agent can install or swap a game's mods itself. Its changes reach the
games host Steam runs, executables included. The sandbox's own copies of the
library's Proton, Steam Linux Runtime and Steamworks Shared folders are mounted
over the originals. The Steam client, login, app manifests and compatibility
prefixes live in the shared sandbox home, so a login saved there is open to
every sandboxed agent, and the tool copies in
`~/.local/share/agent-sandbox/steam-workspaces/shared/tools`. Since the
manifests are private, update or verify games and install new Proton versions
in host Steam, not in the sandbox client. Run one sandbox Steam client at a
time: sandboxes sharing the home don't see each other's.
Proton Hotfix in the sandbox gets
`PROTON_HIDE_NVIDIA_GPU=1` and `PROTON_DISABLE_NVAPI=1` in `user_settings.py` for
Gears of War: E-Day. Select Proton Hotfix under the game's **Compatibility**
settings in the sandbox client.

The worktrees listed in `~/.config/agent-sandbox/steam-worktrees`, one
canonical directory per line, are the ones enrolled while Steam was opt-in.
Every agent launched from one of them or below it (bot homes aside) keeps that
worktree's private home and tool copies in
`steam-workspaces/<hash>`, with its Steam login, prefixes, caches, pnpm store
and agent sessions, and only one sandbox at a time runs there. The first
OpenCode launch in one copies OpenCode's sessions from the shared home, where
OpenCode ran before. Antigravity chats there keep their per-chat store and take
their sign-in from the private home. New worktrees don't need listing; removing
a line moves that worktree to the shared home and leaves its private state in
place.

Inside a sandbox, run `sandbox-display up` and
`swaymsg exec -- sandbox-steam`. If Steam asks for a login, right-click the
agent's tab, choose **Open game stream** ([Sandbox displays](#sandbox-displays))
and sign in with **Remember me** checked. Do that on the computer the sandbox
runs on: the page is plain HTTP, so from another device your password would
cross the network readable.
Quit with `sandbox-steam -shutdown` after saving the login. Later launches use
offline mode by default.
`sandbox-steam` sets `DISPLAY` to sway's Xwayland itself, and starts Steam
without the proxy variables. For each game,
set its Steam launch options to
`sandbox-steam-game %command%` before launching it. It
starts the game with `LD_PRELOAD` cleared, since Steam's overlay library fails
to load there; it is a static binary, so the preload doesn't reach it either.

## Sandbox lifetime

The sandbox name is the suffix of the `agent-sandbox@<suffix>.service` user
unit that the SSH helper still uses for its long-lived container.
Every invocation creates its own fresh instance of
that sandbox: a new container from the sandbox image, named
`agent-sandbox-<suffix>-h<id>`, with the agent as the container's main
process. A name longer than 56 characters keeps the start of its suffix and
adds an eight-character digest of the whole, so the egress gate's socket path
for it stays within the 107 bytes a Unix socket allows. Harnesses on one service never share a runtime, the container lives
exactly as long as its harness, so the last harness to quit takes its whole
instance down, and a later launch starts from a fresh container. Only state
mapped from the host carries over between instances: the persistent sandbox
home, the shared project directories and the other bind mounts. The
container's writable layer, its `/tmp` and any Docker volumes are discarded
when it stops.

The persistent home doesn't keep everything. `agent-sandbox-clean` deletes it
all except arXiv watches, the agent and Steam logins, `.ssh`, `.orca-relay`, Steam's own
directory, sccache, the Unreal, s&box (`~/.cache/sbox`) and NVIDIA (`~/.cache/nvidia`)
shader caches and the package managers' download
caches (Cargo's `registry/cache` and `git/db`, npm's `_cacache` and pnpm's
metadata without `dlx`), and empties the sandboxes' `/tmp` root. Each download
cache then loses entries older than 30 days and, past 10 GiB, its oldest
entries; a Cargo Git database goes whole. Listed Steam worktrees keep their own
caches, and pnpm store, in their private homes. It refuses while a sandbox is running or
starting, apart from the shared Codex server, which it stops. A sandbox launched during a
clean waits for it to finish. The `agent-sandbox-clean` user timer runs
`agent-sandbox-clean --if-older-than 7` hourly, so it lands at the first idle hour once a
week has passed since the last clean. By hand, `agent-sandbox-clean --dry-run` lists what
would go and `agent-sandbox-clean --now` deletes it.

`agent-sandbox-kill` stops and removes every sandbox, including the stacks they started:

| Command | What happens to the shared home |
| --- | --- |
| `agent-sandbox-kill --all` | It stays as it is |
| `agent-sandbox-kill --clean` | It is cleaned straight away, as above |
| `agent-sandbox-kill --purge --yes` | It is deleted, with every login, Steam save, SSH key and Steam workspace |

Add `--dry-run` to any of them to see what would be stopped and deleted. Without an
option, `agent-sandbox-kill` and `agent-sandbox-clean` change nothing and exit 2.

If sandboxes stop starting after a change to the launcher, go back to the earlier Bash one
with a file on the host. It applies to the next launch, without a rebuild:

```sh
touch ~/.config/agent-sandbox/use-old-launcher
```

Each launch then says that it uses `agent-sandbox-old`. Remove the file to return to the
current launcher. Running sandboxes keep the launcher they started with. The old one doesn't
hold off `agent-sandbox-clean` while it starts.

Orca's pane, worktree, terminal, launch-token, and hook
environment travels with the agent process. Further arguments go to the
selected agent.

Each container also publishes sandbox ports `8080` through `8084` on five
host ports that stay with the sandbox's identity across restarts: the bot for
a bot's sandbox, the worktree for one started in a Git repository, the chat
account sandbox, or the instance name. `agent-sandbox-preview-ports` gives each
identity a block from `19000` to `20999`, picked from its hash and moved to the
next free block on a collision, and records it in
`~/.local/share/agent-sandbox/preview-ports`; a removed worktree gives its
block back. When the block is in use, such as by a second sandbox of the same
worktree, that launch searches for free ports from `18080` instead, as
disposable siblings always do. They are published on
every interface, so any device on the LAN can open a running preview without
signing in. Agents choose an unused port from `$AGENT_PREVIEW_PORTS` other than
`8084`, which the game stream page holds, and bind the server to `0.0.0.0`. `AGENT_PREVIEW_URL_8080` through
`AGENT_PREVIEW_URL_8084` give the corresponding URLs on the host's LAN address,
found from its default route when the sandbox starts, or on `127.0.0.1` when
there is none. The same URLs open in a host browser, Orca's host-side browser,
other sandboxes (through their egress proxy) and on other devices. Tests a
sandbox runs against its own server use `http://127.0.0.1:<sandbox port>`,
since clients that ignore the proxy variables can't reach the LAN address. For the loopback fallback, the
entrypoint forwards each host port to its sandbox port on the container's
loopback with `socat`. These links work only
while the preview server and its container are running. After rebuilding the
config, start a new sandbox to pick up the mappings.
`bot-sandbox-refresh --dry-run` shows which bots' sandboxes run an older image
and what a restart would cost each, and `--yes` restarts the idle ones. When it
restarts a bot's sandbox, it sends the bot an Orca note
(`--type note`, which asks for no reply) saying its running servers and `/tmp`
are gone, but only when the restart cost it something: a server on a preview
port, any process under the agent other than the sandbox's own services and MCP
servers, a process left detached, an app on its display, another session in the
container, or an active Orca worker in its home. It reads the container's
processes with `docker top` and its sockets from the host's `/proc` before
stopping it, and sends the note whenever it can't tell. Otherwise the note
would only wake an idle chat, so none is sent. A note Orca refuses, such as one
to a bot waiting on the sender's answer, is logged with Orca's error and
skipped. MCP servers count as the sandbox's own even when they hold state, such
as the binaries r2mcp or a started REA has open, the craft apps' documents or
the Playwright server's browser: an idle bot's session starts them again, and a
notice for each would wake every idle bot that used one. A sign-up browser, a
goal plan, a Ghidra server or a 3D engine (Sculta, Hullyeah, BoneDry, Jolteon or
RootCause) that a session has started still causes the note.
A new service the entrypoint starts, or a new MCP server, has to be added to the
refresher's list of the sandbox's own processes, or an idle bot that runs it gets
a notice. The message lists the
usual preview URLs if the refresher can confirm all five ports are free.
Otherwise, it points to `AGENT_PREVIEW_URL_*` in the new session.

Run the Node.js notification tests against fixture bots and local ports with
`nix build '.#checks.x86_64-linux.bot-sandbox-refresh'`.

Orca saves local clipboard image pastes under `/tmp/agent-media`, which is
shared with the sandbox at the same path. The sandbox's private `/tmp` cannot
read host files saved directly there. Sandboxes get no other view of the
host's clipboard, display or screenshots. After updating Orca, restart the desktop app for the paste path
change to take effect; existing sandboxes already mount the media directory.

Agent-generated screenshots, recordings and other development captures go in the
current repository or worktree root's globally Git-ignored `.tmp/` directory.
Repository mounts already share these files at the same absolute host paths.

## Claude's login

Only the host renews Claude's login. A refresh token works once, so a sandbox
holding a copy could renew it first and leave the host with a used one, at which
point Claude Code signs the host out.

- `claude-login-renew.timer` checks `~/.claude/.credentials.json` every five
  minutes and renews it with two hours left, even when no Claude is open. It
  starts Claude Code against a local stand-in for the API that refuses the
  current token. Claude Code then renews by itself, under its own locks, and no
  prompt reaches Anthropic.
- `agent-sandbox-credentials` copies the access token, never a refresh token,
  into the shared sandbox home, each worktree's private home and each running
  participation home. It runs whenever the host's login changes and every five
  minutes, and removes refresh tokens it finds there. Running chats use the new
  token from their next request.
- A sandbox whose token expired keeps its file and works again once the host's
  next token arrives. Sign in on the host: a `/login` inside a sandbox is
  replaced by the host's login while that is valid.
- MCP servers that Claude signed in to on the host aren't copied. Sign in to
  them inside the sandbox.
- One critical desktop notification appears when Claude is signed out, or when
  renewing has failed at least three times with under an hour left. The next one
  comes only after a successful check.

A Claude account that Orca selects through `CLAUDE_CONFIG_DIR` isn't covered.
Its directory is mounted writable, refresh token included. The sandbox and the
host then share one file and its locks, so neither holds a stale copy.

See `journalctl --user -u claude-login-renew -u agent-sandbox-credentials`.

## Codex's and Antigravity's logins

The launcher copies the host's `~/.codex/auth.json` and
`~/.gemini/antigravity-cli/antigravity-oauth-token` into the sandbox home when
the host's are newer, refresh tokens included, so any process in a sandbox can
read them. The Antigravity token reaches beyond the AI service: its scopes are
`openid email profile`, `aicode`, `cclog`, `experimentsandconfigs` and
`cloud-platform`, which covers every Google Cloud resource the account can use.

## Grok's login

Grok follows Claude's rule: only the host renews. If xAI takes a refresh token
only once, a sandbox with a full copy could renew first and sign the host out.

- `grok-login-renew.timer` checks `~/.grok/auth.json` every five minutes and has
  Grok renew it with half an hour left, by listing its models. No prompt is sent.
- `agent-sandbox-credentials` gives the shared sandbox home and each worktree's
  private home a copy without refresh tokens or API keys, when the host's login
  changes and every five minutes. A running Grok picks up the new copy by itself.
- A sandbox whose copy expired says it isn't signed in, and works again with the
  host's next login. Sign in on the host with `grok login`.
- One critical desktop notification appears when xAI refuses the host's refresh
  token.

Grok's settings are in the root-owned `/etc/grok`, on the host and in the
sandbox image. `requirements.toml` can't be overridden: it refuses API keys,
which are billed apart from the plan, blocks the same commands as Claude's
settings, and turns off self-updates, telemetry, trace uploads and the shared
background process. That process listens in `~/.grok`, which sandboxes share, so
one sandbox could otherwise run another's commands. Without it `grok usage` can't
show the plan's limits; use `/usage` in Grok. `managed_config.toml` holds the
defaults and MCP servers. Grok keeps its own choices in `~/.grok/config.toml`,
separately on each side.

The sandbox sets `GROK_FOLDER_TRUST=0`. In a folder it doesn't trust, Grok leaves
out the project's instructions and the hooks that report its status to Orca. A
bot on the host starts as `grok --trust` for the same reason.

See `journalctl --user -u grok-login-renew -u agent-sandbox-credentials`.

## Orca runtime access

The sandbox image uses the desktop `orca-ide` CLI, but a sandbox never sees
Orca's profile, its runtime token, its session database or its Electron state.
Each launcher starts `agent-sandbox-orca-relay` on the host, in a private
directory under `/run/user/$UID/agent-sandbox-orca-relay`. The container gets
that directory's profile, read-only, at Orca's own path (`$ORCA_USER_DATA_PATH`,
normally `~/.config/orca`). It holds an `orca-runtime.json` naming the relay's
socket with a placeholder token, and Orca's CLI shim, both refreshed every
second from the desktop's, so an Orca restart or update reaches running
sandboxes. Chat's attachment and paste folders are mounted read-only beside
them, and a Chat's scratch directory and pinned account home writable at their
own paths.

The relay reads the desktop's `orca-runtime.json` for each connection and
streams Orca's answers back, keepalives included. It doesn't pass requests
through. It builds each request it forwards from scratch:

- the request's ID, method, contract version and invocation IDs;
- params that match the method's reviewed list, with nothing the list leaves out;
- the real token;
- caller evidence naming this sandbox.

That evidence comes from the `ORCA_AGENT_SESSION_ID`, `ORCA_TERMINAL_HANDLE`,
`ORCA_PANE_KEY` and `ORCA_AGENT_LAUNCH_TOKEN` that Orca's launch gave the
launcher on the host. A request whose own evidence or caller params (`--from`,
`--terminal`, the pane key, the caller session) name anyone else is refused,
and so is any request carrying a paired Orca's Run or another execution host. A
sandbox started without an Orca session can read listings but can't act as
anyone.

Every method has its own entry. A method missing from the list, including any
method a later Orca adds, is refused with a `forbidden` error the CLI prints, and so
is a known method carrying a parameter its entry doesn't list:

| Allowed | Refused |
| --- | --- |
| `status`, repo, worktree, project and bot listings, `worktree current` and `ps`, `skills get` | Settings, accounts, pairing, plugins, skill installs, SSH hosts and updates |
| `worktree create`, without a startup command, startup environment or setup script | `terminal create`, `send`, `split` and `close`; `terminal list` without `--worktree`; `agent list`; session listings and transcripts |
| `worktree set` and `activate` on the sandbox's own worktree and its descendants; `worktree set --parent-worktree <its own>` with `--worktree` on any worktree, which takes it over; `worktree rm` only on the sandbox's own and its workers' worktrees | Every other change to another worktree; removing one it took over |
| `terminal show`, `read` and `wait`, and titles, on the sandbox's own terminal and its workers'; `terminal list --worktree` on its own worktree and its descendants, which `worktree-closeout` reads: the relay pins the selector to the worktree id it checked, refuses `active` and `current`, leaves out the visual layout and withholds the whole answer if any row names another worktree | Every other terminal |
| Mail (`check`, `send`, `ask`, `reply`, `inbox`) as the sandbox itself, with `send --chat`, `--item` and `--file`, and `send` and `reply` to paired servers (`--on`); a worker's own Task and Dispatch (`task-update`, including `--note`, `dispatch-show`, and `send --type worker_done`, `escalation` or `heartbeat`); Runs, Tasks and gates it coordinates | `orchestration dispatch`, `reset` and `run-list`; typing into a worker's terminal; peer methods |
| `worker-start` (with `--for`), `worker-show`, `read`, `transcript`, `stop`, `release`, `retain`, `keep-open` and `abandon` on its own and its workers' Dispatches | Any other Dispatch, active or finished; `worker-start --terminal` and `--on` |
| Opening, navigating, listing and closing its own preview tabs in Orca's browser, and reading, scripting and driving them (`screenshot`, `snapshot`, `eval`, `click`, `fill`, `wait`, console and network reads and the rest) while they show its preview, with uploads from the shared directories, downloads into its worktree and the clipboard | Cookies, storage, interception, credentials, profiles, file choosers and drops; every other tab |
| A bot's own items (with `--file`, `--expected-version`, `--force`, `reassign`), memory, connectors (Slack and Linear actions among them), Composio connections and triggers, Google (Gmail, Calendar, contacts, Docs, Drive, Sheets) and replies, in that bot's sandbox; every bot's chats, items, work list, memory history and tool list, read-only | Changing other bots; closing and opening chats, its own included (`bot chats close`, `open`); connector sign-in and keys, Slack and Linear app setup, Composio keys, Google sign-in and accounts; adding or connecting bot tools; the owner's Linear |
| `automations list`, `show`, `runs`, `run`, `create`, `edit`, `remove` and `cancel-run` on a bot's own automations, in that bot's sandbox, and on automations in a worktree the sandbox or its workers made, with a sandbox agent and its model and permission mode, and `webhooks list`, `calls` and `check` on its own hooks; `automations trigger-options`, which reads only the bot listing | Automation prechecks, extra agent arguments, launch arguments or options, run or source contexts, setup decisions, a new workspace per run, a workspace the sandbox doesn't own, a bot's home; other bots' automations and hooks; automations from any other sandbox |

Ownership is read from Orca's orchestration database, which the relay opens
read-only on the host:

- A root coordinator owns every Dispatch in the Runs it coordinates.
- A worker owns its own Dispatch and the Dispatches it created, and so on
  through its workers' workers.
- Owned Tasks and terminals are those Dispatches' Tasks and terminals.
- Owned worktrees are the sandbox's own worktree, its workers' worktrees, and
  any worktree whose chain of parents reaches one of them. A terminal's own
  worktree is the `ORCA_WORKTREE_ID` Orca launched it with. Orca strips that
  from Chat sessions, so a Chat's own worktree (or folder) is the local
  workspace its session record in `agent-session-domain.db` names, looked up
  by the `ORCA_AGENT_SESSION_ID` Orca launched it with; a record for an SSH,
  runtime or WSL host owns nothing.

`worker-list` and `task-list` answers keep only owned entries, and `inbox` is
always this sandbox's own. If the database can't be read, every
ownership-checked call is refused; a profile with no session database yet
simply has no Chat worktree. Only a launch without `ORCA_WORKTREE_ID` reads
the session database, so its errors never refuse a terminal agent.

Automations are checked against Orca itself instead. `automations list` keeps
only the automations that run as this sandbox's bot or in a worktree the
sandbox or its workers made (not one it took over), so another bot's prompts never reach it. `show`, `runs` and `run` must name one automation with
`--id`; the relay first looks it up on the host and refuses it unless it runs as
this bot or in an owned worktree, or if the lookup fails. `runs` therefore needs `--id`, and takes only
`--limit` and `--cursor` besides. `create` and `edit` either name the bot itself
as `--bot` on this computer, or run in an existing worktree the sandbox or its
workers made.
The agent must be Claude, Codex, Antigravity, OpenCode or Grok, and launch setup may
only pick its model and permission mode. Prechecks, extra agent or launch
arguments, run and source contexts, setup decisions, a new workspace per run
and a bot's home are refused, since each runs a command or an agent on the host.
An automation that already has one of them, or another agent, stays the
owner's: it is left out of `list` and refused by every other command. A model
is at most 100 letters, digits and `._:/[]-`. `remove`
and `cancel-run` take only its own automations, and the webhook commands only
the hooks `webhooks list` shows for it.

`run` starts one run at a time. The relay refuses it while the automation has a
run that hasn't finished (pending, dispatching or dispatched in its history),
and if the history can't be read. It can also refuse a `run` made within a
minute of the last one for the same automation, even when that one failed. A run started this way launches
where the automation is set to run, not in the calling sandbox: a bot automation
with a project workspace runs in that project's sandbox. Running a one-time
wait early runs its prompt as though its event or deadline had come, so the
message it posts can claim something that hasn't happened; the wait itself
stays armed, since a manual run doesn't use it up.

Some allowed calls are narrowed on the way:

- Workers and worktree agents start only as Claude, Codex, Antigravity,
  OpenCode or Grok, the agents Orca launches in a sandbox. A `worker-start` without
  `--agent` starts the sandbox's own agent.
- New worktrees skip setup scripts, and `worktree rm` skips archive hooks,
  since a repository's committed `orca.yaml` would otherwise run on the host.
- Page commands that act on a tab carry the URL the relay just checked as
  `expectUrl`, so Orca refuses them if the tab navigated in between; a caller's
  own different `expectUrl` is refused.
- Google calls carry the bot's own Orca bot token, which the relay holds, so
  Orca grants only that bot's Google access; without one they're refused.

Orca's browser shows the human a sandbox's preview, and lets a bot check how
it renders there. `tab create` and `goto` take only this sandbox's
`$AGENT_PREVIEW_URL_*` addresses. `goto` and `tab close` must name, with
`--page`, a tab the sandbox opened; without one Orca would act on the user's
current tab. Tabs open in an isolated profile, *Agent sandbox previews*, with
no sign-ins; the relay creates it once with Orca's own profile call.

Commands that read or drive a page (`screenshot`, `snapshot`, `eval`, `click`
and the rest) work on a tab the sandbox opened; without `--page` they take the
last one it opened. Before each, the relay looks the tab up in Orca and refuses
unless it still shows one of the sandbox's preview origins or `about:blank`.
A preview page can redirect itself, or be clicked through, to any other site,
with the isolated profile's empty cookie jar, never the user's; the check keeps
a sandbox from reading such a page back. Commands that act on the page also
carry the checked URL to Orca; read-only ones can still race a redirect landing
between the check and the command. `upload` takes files the way `--file` does,
and keeps the copies until the tab closes or for ten minutes, since the page
reads them later.
`download` saves into an absolute path in the sandbox's worktree, never over an
existing file or through a symbolic link: Orca downloads into the relay's
staging directory and the relay copies the file there. `clipboardRead` and
`clipboardWrite` use the host's clipboard, so a page or a sandbox can read or
replace what the owner copied. Cookies, storage, interception and credentials
stay refused, since they reach the profile.

Files attached with `--file` (`bot item set` and `comment`, `orchestration
send`) are read by Orca on the host, so the relay stages them: it opens each
path without following a final symlink, checks the file's real path is inside a
directory the sandbox shares with the host at the same path (`~/projects`,
`~/projects-archive`, `~/Downloads`, `~/orca/workspaces`, `~/.orca/bots`,
`~/nix` and, outside the work variant, the Unreal and img2char3d directories),
copies it, up to 64 MiB and 32 files, and 1 GiB staged at once, into a
directory on disk only the relay and Orca can read
(`~/.local/share/agent-sandbox/orca-staged`), and passes Orca that copy.
Orca copies attachments into its own store before it answers, so the relay
deletes a request's copies once it's answered or the connection closes. A file elsewhere, such as the sandbox's
`/tmp`, has to be copied into the worktree first.

### What sandboxed agents can't do through Orca

These are deliberate limits, not faults:

- Anything that runs a command on the host: terminals (apart from reading its
  own and its workers'), `agent launch`, `computer`, plugins, adding or
  connecting bot tools, automation prechecks and launch arguments. Any of them would reach host switching, `main` merges and
  the secret store, which stay with Tohru on the host.
- Services that act with the owner's own credentials or set them up: Google
  sign-in, its OAuth client and default account, Slack and Linear app setup,
  the owner's Linear, and Composio's API key.
- Attachments and uploads from outside the shared directories, downloads
  outside the worktree, and browser cookies and storage.
- Item reads on paired servers, since Orca 1.4.308 has no `--on` for them.
- Listings of other agents: `terminal list`, `agent list`, session listings
  and transcripts, `run-list` and other parties' inboxes.

`settings.get` is refused, so `skills get` leaves out the artifact-publishing
part of its guides even when artifact sharing is on.

Orca's WebSocket transport (`ws://0.0.0.0:6768`) answers only paired devices'
tokens, so without the runtime token or a pairing a sandbox can't use it, and
the launcher no longer forwards `ORCA_PAIRING_CODE` or `ORCA_REMOTE_PAIRING`.
The relay's log is `relay.log` in its directory; it names each method and every
refusal, never parameters.

For each agent launch, the command opens a private Unix socket in its own
directory, `/run/user/$UID/agent-sandbox-orca/session.*`. That directory, and
no other launch's, is bind-mounted into the sandbox. The launcher refuses a
socket path outside such a directory.
The host proxy forwards only to Orca's current `127.0.0.1` hook port and puts
Orca's current hook token on each event; it reads the endpoint file for each
connection, since an Orca restart changes both.
The agent's curl shim sends only Orca hook URLs through this socket. Other
requests use normal curl. Orca's hook token still authenticates each event.
The socket and proxy are removed when the agent exits. Each direct launch syncs
Orca's managed hook scripts and settings into the sandbox, including changes
from an Orca update. Codex's managed hook trust hashes are refreshed while
preserving other sandbox configuration and per-hook enabled choices. Orca's
`~/.gemini/config/hooks.json` for Antigravity is copied as it is, and the
workspaces Orca pre-trusts in the host's agy `settings.json` are added to the
sandbox's, so agy's trust menu can't swallow a drafted prompt.
Orca's `~/.grok/hooks/orca-status.json` for Grok is copied as it is too.

The bridge was checked from an isolated Docker container against the live
Orca listener. An unsigned request received HTTP 403, and a signed Codex
`SessionStart` event from a test agent pane received HTTP 204 and appeared in
Orca's persisted status. A separate test confirmed the proxy follows an
endpoint port change.

The direct launch remains experimental. The local Orca process cannot see the
agent process directly. The hook bridge translates process IDs, in the header
and in the form field Antigravity's hook posts, and Codex and Antigravity
transcript paths to their host locations. A Grok event names its home instead,
which always becomes the sandbox home's `.grok`. Orca reads the first record of agy's
transcript to tell the root conversation it resumes from a subagent's, so
without that translation a sandboxed agy session would have no resume ID. The Nix-built Orca also recognizes
`~/.local/share/agent-sandbox/home/.codex` as a local account home for history,
resume and **Continue in chat**.

After rebuilding, restart Orca to load the recognized account home. Existing
terminal sessions with host-translated transcript paths can then continue in
Chat without copying or moving their history. Chat passes that account's
`CODEX_HOME` through the launcher, which mounts it writable at the same absolute
host path. Older sessions still reporting the container's `~/.codex` path need
to be resumed in a terminal with the current launcher first.

### Open risks

These aren't closed yet:

- **SSH workspaces.** A sandbox reached over SSH talks to Orca through the
  remote's own bridge in `~/.orca-relay`, which this relay doesn't cover.
  Closing it needs the same scoped relay on the SSH side, or the bridge
  pinned to one sandbox's identity and method list.
- **Repository configuration that host agents load.** Orca runs some agents on
  the host for its own features, such as a bot's tool sign-in with
  `claude mcp login` in the bot's folder. Those agents load `.claude/` settings,
  hooks and `.mcp.json` from that folder, and a sandbox can write them in any
  repository or bot home it mounts read-write. Closing it needs those host
  runs to ignore project settings (`--setting-sources user` and no project MCP),
  or to run in a sandbox too.
- **Ownership by terminal handle.** Orca records who created a Dispatch by
  terminal handle. A handle reused by a later, unrelated Dispatch would carry
  the earlier owner's rights over Dispatches it then creates. Orca issues new
  handles per session, so this needs a reused retained terminal.

## Orca's own Git on the host

Orca runs Git on the desktop, as jesse, in every repository and worktree it
shows: status and diff polling, commits, worktree creation and removal, pull,
clone, fetch and push. Sandboxes can write those repositories' `.git/config`,
`.git/info/attributes`, worktree config and `.gitattributes`, and plain Git
runs programs they name. Orca's `git`, `gh` and `glab` calls therefore go
through a wrapper (`pkgs/cli/orca-host-git`, selected by
`ORCA_HOST_GIT_PATH`). `gh` and `glab` find it as `git` on their PATH, so the
Git they run is covered too.

The wrapper never reads repository config to decide what to override: a
sandbox can change it between the wrapper's read and Git's own. Instead every
call gets the same protections, from system, global and Orca's command-line
config only.

- **Pinned programs.** `core.fsmonitor=false`, `core.pager=cat`, no
  `core.alternateRefsCommand`, and the global value or Git's default for
  `core.askPass`, `core.sshCommand` and every `gpg.*` program. Credential
  helpers, URL-scoped ones included, are emptied and only the system and
  global helpers are added back. Editors are `:`, and `diff`, `log` and `show`
  get `--no-ext-diff`.
- **Transports.** On the host, Git may only use `https`, `http` and `ssh`
  (`GIT_ALLOW_PROTOCOL`), so a remote helper the repository selects with
  `remote.*.vcs` or a `<transport>::<address>` URL, `ext::`, and local
  transports that would run `uploadpack` are all refused, whatever
  `protocol.*.allow` says.
- **Only what needs the network or the credential helpers runs on the host:**
  fetch, push, ls-remote, credential, `remote update`/`prune`/`show`/`set-head`,
  `version`, and the host halves of pull, clone, `remote add -f` and
  `worktree add`. So does `worktree list`, which only reads the
  administrative files and would show every worktree outside the repository
  as prunable from the jail. None of them reads attributes, runs a diff
  driver or formats commits. Help never
  runs on the host: any `--help`, `--man`, `--web` or `--info` sends the call
  to the jail, since help starts the repository's `man.<tool>.cmd` or
  `browser.<tool>.cmd`. Host commands run with every repository hook switched
  off: `core.hooksPath` is the global value or
  `/dev/null`, and `hook.<event>.enabled=false` for every event. That needs
  Git 2.56, so the wrapper uses `pkgs.unstable.git`. No command, on the host
  or in the jail, starts automatic housekeeping (`gc.auto=0`,
  `maintenance.auto=false`): on the host gc and prune run
  `gc.recentObjectsHook`, a list that a command-line value can't empty, and
  in the jail gc prunes worktrees it can't see. Alternates are listed with `core.alternateRefsCommand=true`.
- **Pushes** run only the `pre-push` hooks that system and global config
  name, such as the Betterleaks scan, from a hooks directory in the store,
  plus the global `core.hooksPath`'s `pre-push` if one is set. The repository
  can't change, disable or add to them.
- **Everything else** (status, diff, log, show, reflog, rev-list, rev-parse,
  config, branch, tag, add, commit, checkout, merge, rebase, stash, prune,
  repack, `pack-refs`, `multi-pack-index`, worktrees, `cat-file`, help, and any command the wrapper
  doesn't know) runs in a bubblewrap jail. Outside a repository, a directory
  that is or contains the home directory isn't bound, so global config still
  reads there. Filters,
  diff and merge drivers, fsmonitor and hooks still run there, but with no
  network, an empty read-only `/home`, `$HOME`, `/run` and `/mnt`, an empty
  `/tmp`, a cleared environment, and only the repository's work tree and Git
  directories writable, so they reach nothing a sandbox can't already reach.
  A write anywhere else fails instead of vanishing with the jail. Global Git
  config and the global excludes and attributes files are visible read-only.
- **Pull, clone and `worktree add`** are split: the fetch, or the clone or
  worktree without a checkout, runs on the host, then the merge
  (`pull . <fetched ref>`) or the checkout runs in the jail. A new worktree
  stays locked until its checkout is done, as with Git's own `worktree add`.
- **`worktree prune` does nothing** and succeeds, with a note on stderr. On
  the host, Git's prune deletes inside whatever an administrative directory
  under `worktrees/` links to. In the jail, a worktree outside the repository
  that moves or is still being added looks deleted. `gc` and `maintenance`,
  whatever their tasks, do nothing the same way, since both prune worktrees,
  and in the jail even `gc.worktreePruneExpire=never` doesn't keep a worktree
  without an index. Orca runs neither. Removing a
  worktree from Orca still deletes its own entry. `worktree move`, `remove`, `lock` and
  `unlock` bind the worktree's parent directory, and `repair` binds the
  worktrees it names.
- **`init <directory>`** creates the directory and runs from inside it, so the
  repository lands where Orca asked.
- **Exposed paths.** The jail only binds the work tree Git finds from Orca's
  directory without repository config: the nearest directory with a `.git`,
  or the work tree Orca passes. It also binds a Git directory inside that
  work tree, inside an enclosing `.git` (submodules), or a linked worktree's
  directory under the `worktrees/` of a common directory named `.git` or
  `*.git`. Anything else, such as a `core.worktree` or `gitdir:` pointing
  elsewhere, is refused, and so is any
  path that is or contains the home directory or Tohru's home. Each directory
  is opened and checked once, then bound by its descriptor, so swapping a
  path for a symlink afterwards changes nothing.
- **Host commands' repository.** A sandbox can own a repository whole, or
  point its worktree's `.git` or `commondir` at a Git directory of its own
  whose refs, reflogs or `FETCH_HEAD` are symlinks to files outside. So every
  command that runs on the host in a repository (fetching, pushing, `remote`'s
  network commands, `worktree add` and `list`, and pull's fetch) first finds
  its Git and common directories and refuses any the jail would refuse, so,
  as in the jail, a bare repository is refused unless its directory is `.git`
  or lies in one; a bare `*.git` or `.bare` repository can't be fetched or
  pushed through the wrapper. Git
  then runs with them pinned in `GIT_DIR`, `GIT_COMMON_DIR` and
  `GIT_WORK_TREE`, so a `.git` file changed after the check changes nothing,
  in a mount namespace where both are remounted `nosymfollow`, so no symlink
  in them leads anywhere. Git keeps the whole filesystem and the network: the
  caller is root in a user namespace of its own only to make the mounts, and
  Git then runs as the caller again in a nested one, so ssh and credential
  helpers find the home directory. In a user namespace, files root owns
  belong to nobody, and ssh refuses a config file nobody owns, so Git's ssh
  runs outside it: Git starts a stand-in that hands its arguments, Git's
  protocol version and the stream over a private socket to a broker the
  wrapper started beforehand as the caller, which runs the ssh command Git
  would have run and reports its exit status. `ls-remote`, `credential`, `version` and
  `clone` use no existing repository and run as they are.
- **Repositories sandboxes share.** On hosts with the agent sandbox, `~/nix`
  is named in `ORCA_HOST_GIT_SANDBOX_REPOS` (the package's `sandboxRepos`).
  Sandboxes write only part of its Git directory, and can plant a symlink or
  a symbolic ref there whenever they like, after the launcher's check. Besides
  the host side above, every jailed Git call there remounts its `objects`,
  `logs`, `worktrees`, `refs/remotes`, `refs/tags` and each
  `refs/heads/<prefix>` `nosymfollow`. So fetching, pushing, adding
  worktrees, packing, pruning or writing reflogs and `FETCH_HEAD` can't reach
  `main`, `packed-refs`, the config or any file outside through a symlink. In
  the jail, the caller stays root in the jail's user namespace, without
  capabilities, so its hooks and filters run as uid 0 there with no more
  access than before. A trusted `reference-transaction` hook also refuses any
  change to a ref sandboxes can't write themselves (top-level branches,
  `main-worktree/` and other worktrees' refs, stash, notes, replace), however
  Git reached it, so a symbolic branch or `HEAD` pointing at `main` can't move
  it. It covers every jailed command in a sandbox's worktree and every host
  command, the main checkout's included, where `worktree add -B` would
  otherwise follow a symbolic branch to `main`; Orca's own `refs/orca/` and
  the wrapper's pull refs stay writable. Repository and global config
  can't switch it off, and turning the event back on runs no hook of a
  sandbox's, since `~/nix`'s config is out of their reach. Its worktrees'
  `config.worktree` files are not, so the wrapper refuses every command there
  while `extensions.worktreeConfig` is on. In the main checkout's jail Orca can
  still move `main` (the local base sync) and delete or pack branches. From a
  sandbox's worktree, packing fails while a top-level branch is loose, since
  pruning it would change a ref sandboxes can't write; Orca packs from the
  main checkout.
- **`push --no-verify`** is refused, like the Betterleaks push gate does for
  the PATH Git.

Terminals and the agents Orca starts aren't affected: their `git` is whatever
their shell finds. Orca on SSH and WSL hosts runs Git there, not through this
wrapper. The jail needs unprivileged user namespaces on the desktop; without
them those calls fail rather than run unconfined.

Limits:

- **Hooks and filters that need the network, the home directory or `/tmp`**
  fail in the jail: signed commits through a GPG agent, Git LFS downloads,
  hooks that call a server, alternates under `$HOME`, `commit -F` with a file
  in `/tmp`. Orca itself passes none of these. Use a terminal for those.
- **Repository hooks never run on host-side commands**, `pre-push` included,
  and a `post-checkout` hook sees the jail's checkout of `HEAD` rather than
  the worktree or clone that created it.
- **Worktrees directly in the home directory** can't be removed or moved
  from Orca, since that would expose the home directory.
- **`worktree repair` without paths** only repairs worktrees inside the
  repository.
- **Stale worktree entries** for worktrees deleted outside Orca stay in
  `.git/worktrees/` and show as `prunable` in `git worktree list`. Nothing
  prunes them automatically, nix-land included, and neither `gc` nor
  `maintenance` runs through Orca. Prune by hand in a host terminal, after
  stopping every sandbox and agent that can write the repository, since a
  writer could swap an entry for a symlink after the check: check that no
  entry is a symlink (`find .git/worktrees -maxdepth 1
  -type l` prints nothing), preview with `git worktree prune -n -v`, then run
  `git worktree prune`.
- **Writes outside the repository** fail: `config --global` changes,
  `init --separate-git-dir`, `init` in the home directory itself, and output
  files such as `archive -o ~/x.tar`.
- **Local remotes** (`file://` or a path) can't be fetched, pulled or cloned
  from Orca.
- **Remote URLs**, `insteadOf`, proxies and TLS settings in repository config
  still decide where Orca fetches and pushes, so a sandbox can redirect them,
  including the credentials a trusted helper sends there. Betterleaks still
  scans each push.
- A pull's merge commit names its source as the local repository.
- **Git you run yourself.** A `git status` you type on the host, in a
  repository a sandbox can write, gets none of this.

## Land a sandboxed Nix worktree

The Nix sandbox can write branches under an existing prefix, such as the
worktree's own `malinoskj2/<x>`, but not `main`, other top-level branches or
`packed-refs`. Commit on the worktree's branch and give Tohru the branch name
and the committed SHA.

Any sandbox can move any prefixed branch, so `nix-land` requires a pinned
commit: land with `nix-land BRANCH --expect SHA`, or use `--dry-run` when you
explicitly want to check without pushing. Live `nix-land` already runs its four
checks and builds `home` before pushing, so a separate pre-land `--dry-run` is
not required. It stops if the branch no longer points at that SHA, and merges
the SHA itself, not whatever the branch points at later. A worktree with a
detached HEAD lands with `--from-worktree PATH --expect SHA` instead. It
validates flake structure and local outputs in one pure evaluation, batches
non-host checks in one build, and builds only `home` separately, scaling cores
dynamically up to ~90% of CPU with automatic fallback to `--max-jobs 1 --cores 4`
on cgroup OOM. During a normal landing, the switch service keeps the pre-push
build and activates it after it verifies the published commit.

After a live landing, the original coordinator closes the finished item from
the bot chat and Run that dispatched the worker. Wait for shared approvals
and any active or paused work that still needs the checkout. For each
eligible one-off, run one of these commands from outside the checkout.

```sh
item-close NUMBER --landed DISPATCH repo-land EXPECT_SHA LANDED_SHA
item-close NUMBER --landed DISPATCH nix-land EXPECT_SHA LANDED_SHA
```

Use the latest completed linked Dispatch, the full SHA passed to `--expect`
and the full SHA returned by `LANDED`. A failed or preview landing never
qualifies. The command marks the item done before invoking
`worktree-closeout`. Plain `item-close NUMBER` still lists candidates for
manual inspection. Preview a closed item's landing with `item-close --dry-run
NUMBER --landed DISPATCH TOOL EXPECT_SHA LANDED_SHA`.

The checkout must still have the reviewed HEAD. Nix requires the landed
revision on local `main` and the reviewed commit in its history. For
`repo-land`, closeout checks `refs/repo-land/landed` even when local
`main` lags. If the reviewed commit is absent from the landed revision's
history, the exact ordered series ending there must match the reviewed
commits in author, message, paths, modes and blob IDs. A changed base blob
or merge in either series blocks this proof. Local branches remain intact.

Each live request prints a private record directory under
`$XDG_STATE_HOME/item-close` (default `~/.local/state/item-close`). Record
blockers on the item. For a scheduled release the coordinator starts a
bounded background retry with the same checkout identity and landing
arguments. It rechecks the closed item and all guards each time. Inspect
`log`, `retry.log` and the final `status` there. Missing status means the
outcome is unconfirmed. If the Run disappears, release stalls or any other
guard refuses, leave the checkout for investigation and daily cleanup.
Neither retry nor fallback grants permission to override a refusal.

For other merged one-offs, preview `worktree-closeout --dry-run
'id:<worktree-id>'` before closeout. Use the coordinator's original Run.
In a bot chat, Orca links that Run and the original task to the checkout
instance even when the coordinator has no terminal. Closeout checks every
worker in that checkout, including follow-ups. Each must have finished,
exited and been released with a captured or empty terminal archive. If
automatic release is pending on a manual closeout, retry after it completes.
A Dispatch without a workspace blocks cleanup unless the local list and
`worker-show` agree on a failed `worktree_create` with no assigned or residual
resources, no creation effects and no outstanding requests. Orca reports
`never_attached` for this case. On older versions that report `missing_status`,
both durable records must also show the same failure to refresh the remote
base before checkout creation. Compact rows, interrupted `worktree_creating`
stages and error text alone cannot prove non-creation. Closeout never
clears keep-open or stops a worker. The legacy `--skip-idle-check` option
is still accepted and all safety checks still run.

Closeout uses `rsync -a --partial` without checksums to copy untracked files
and `.tmp/` into the main checkout's `.tmp/<worktree-name>/` without
overwriting. It omits recognized compiler
outputs, caches and installed dependencies with supporting metadata. A
directory named `build`, `target` or `dist` alone proves nothing. Keep
reports, gallery manifests, originals and references together. Pin files
that need their original location with `.tmp-sweep-keep` before landing.
Pins, nested checkouts, unexpected ignored files and archive conflicts
block automatic closeout. A read-only main checkout can also block the
backup. Preserve any published links before retiring their source paths.

Closeout then moves the worktree to a sibling quarantine directory,
verifies backed-up files byte for byte and compares symlink targets. It checks
for processes that still hold a working directory, file descriptor, or
mapping in the checkout. Closeout skips unreadable entries for processes
whose effective and filesystem UIDs differ from the caller's UID. It
reports how many of those processes it skipped. For the caller's UID,
permission errors block closeout unless the process clearly started before
the checkout's `.git` file was created, is an isolated passt or pasta network
helper, or is one of the three processes a login starts: the caller's systemd
user manager, its `(sd-pam)` helper and the `ssh-agent` of `ssh-agent.service`.
Those three must match by name, cgroup, parent process and command line.
Closeout lists the same-UID processes it skipped. `--allow-uninspectable` also skips unreadable entries for newer
processes even if they still hold files in the checkout. Never use this override
for managed closeout. Unreadable same-user `zword-mcp` processes always block,
including older servers and those in nested PID namespaces. Their parent
directory says nothing about their files or mappings. New host and sandbox
sessions start Zword on demand. After 15 seconds of inactivity Zword can
exit once calls, background jobs and attached local clients have cleared.
The next request reopens the same store. Older launchers can keep a server
until the owning session ends. Let those sessions finish normally and retry
the original preview once the servers exit. Readable references
always block removal, except that a sandbox's own helpers (socat port
bridges, docker-init, D-Bus, PipeWire, sway, swaybg, wayvnc and Xwayland) whose
only reference is their working directory are listed as skipped: a sandbox
whose agent has finished keeps them until it stops, and sandboxes now start
them from `/`.

A sandboxed agent closes out the worktrees it and its workers made the same
way, from its own worktree: the relay answers closeout's `terminal list`
for any worktree the sandbox owns. Its process scan sees only its own
sandbox's processes; Orca's agent and terminal checks cover the others.

A refusal before Git removal triggers an attempt to restore the original
path. After SIGKILL, look for the checkout under
`<worktree>.closeout.*/checkout`. If Git stopped partway through removal,
consult the preserved backup and check which files and Git registration
remain before retrying.

Use `orca-json` in place of the Orca CLI for JSON output without startup log
lines. Use `orca-json --text` for the human-readable format.

## Read media container diagnostics

Run `media-inspect ps` to list the most recent 128 media containers and their
states. Run `media-inspect inspect NAME` for the health, restart count, exit
code, and OOM status of a container. Run `media-inspect logs NAME` to count its
latest 100 log lines and the lines with recognizable warning or error prefixes.

The media host publishes a snapshot about once a minute. A new sandbox mounts
the snapshot directory read-only when the media share is available. Every
result includes its capture time. `media-inspect` refuses snapshots older
than five minutes or more than thirty seconds ahead of the client clock.

## Read the media library

Every agent sandbox the `agent-sandbox` launcher starts on `home` mounts
`/mnt/media`, the media host's `/media` export, read-only at the same path:
Orca workers and terminals (`agent-sandbox-exec`, with or without a display),
bots' sandboxes, Steam workspaces with their private homes, resumed sessions
and the SSH sandboxes `agent-sandbox@<alias>` runs. Four containers keep
their narrower mounts on purpose: `--participation` containers, which run a
tool-free group-chat decision with no workspace mounts; `sandbox-runner`'s
disposable siblings and Compose stacks, which get none of the shared
directories; and `agent-sandbox-codex-server`, the image-generation Codex
app-server, which sees only the sandbox home. The work VM's sandboxes have no
media share. The launcher looks inside `/mnt/media` first, which mounts an
idle automount, then binds it only when `/mnt/media` is a plain directory (no
symlink in the path) whose own mount is NFS. A share that doesn't mount
within the automount's 10-second timeout, or an autofs point with nothing on
it, leaves it out and the sandbox starts without it. The bind is `readonly,bind-recursive=disabled`: it carries
the NFS mount alone, never the autofs point beneath it or anything the host
mounts inside it, and a submount the container crosses into on the server
inherits the bind's read-only flag. The container has no capabilities, and a
user namespace made inside it can't remount an inherited mount writable. A
symlink inside the share resolves within the container's own mount tree, so it
can't reach host paths.

Exposure: every sandbox, including a prompt-injected one, can read everything
under `/media` that jesse's squashed UID can read: the whole media library,
`/media/models`, and the Below mirror in `/media/below/home/store` (home's
process, cgroup and sensor history). Keep anything sandboxes shouldn't read,
such as secrets backups, out of `/media`. Writes stay limited to
`/mnt/media3/agent-sandbox` and `/mnt/media3/agent`.

The bind holds the NFS mount busy, so `/mnt/media` no longer unmounts after
ten idle minutes while any sandbox runs. The share is a hard mount, so a
process reading it while the media host is down waits rather than failing,
and `docker stop` of such a container can wait on it too. A sandbox started
while the share was down has no `/mnt/media` until it restarts. Running
sandboxes keep their mounts until they restart: a switch alone gives them
nothing.

After a switch, check from a freshly started sandbox:

```sh
findmnt -rn -M /mnt/media -o TARGET,FSTYPE,OPTIONS   # nfs4 with ro
ls /mnt/media | head
touch /mnt/media/.sandbox-write-test                  # Read-only file system
mkdir /mnt/media/.sandbox-write-test                  # Read-only file system
for d in /mnt/media/*/; do touch "$d.sandbox-write-test" 2>&1 | head -1; done
findmnt -rn -R /mnt/media -o TARGET,OPTIONS           # every line has ro
touch /mnt/media3/agent-sandbox/.write-test && rm /mnt/media3/agent-sandbox/.write-test
```

Every `touch` and `mkdir` under `/mnt/media` must fail with `Read-only file
system`, and the last line must succeed. On the host, `docker inspect
<sandbox> --format '{{json .Mounts}}'` lists `/mnt/media` with `"RW":false`.

## Export an H.264 video

```sh
sandbox-video input.mkv output.mp4
sandbox-video --software input.mkv software.mp4
```

Use this sandbox command for high-quality H.264 exports when the encoder and
file size are flexible. It accepts local MP4, MOV, MKV and WebM files with a
single progressive, even-sized 8-bit 4:2:0 SDR picture stream, limited range
and BT.709 or unspecified color tags. Audio tracks must be compatible with
MP4. It keeps the dimensions and frame timestamps, copies the audio and
publishes to a new path only after checking the output streams.

On NVIDIA, supported inputs decode with NVDEC. Frames stay on the GPU
through NVENC encoding at P5, high quality, variable bitrate and CQ 16.
For unsupported hardware decoders the command uses software. A recognized
hardware failure gets one software retry in a separate file. The software
path uses libx264 medium at CRF 18. The two encoders can produce different
sizes and image quality. Use `--software` to avoid GPU use entirely.

Use FFmpeg directly for a specific encoder, CRF, rate limit, color conversion,
HDR, 10-bit master or frame filter. For container changes alone, use stream
copy where compatible. A single thumbnail can cost more memory and time
to set up on the GPU than to decode on the CPU. Rendering or interpolating
frames is a separate operation from encoding them.

## Measure a job wake

When sampling completion latency, save the JSON from a blocking
`agent-job wait ID` and let that tool call return to the agent. In the next
agent action, run `agent-job resumed ID READER` using the job and reader
IDs from the wait. Append that JSON to the same local timing file. Running
both commands in one script would measure the script's response time.

`agent-timings FILE` reports `reader.wake` for readers waiting at exit. It
separates exit to observation, observation to next action and exit to next
action. Late lookups, status polls, cancellation requests and unpaired
markers are excluded from next-action percentiles. `--events` gives the
opaque interval IDs. A Codex execution with no explicit parent may have a
`windowParent` if only one wrapper was open at its start and enclosed its
whole duration in the same turn and project. These are timing candidates.
Only an explicit ID establishes parentage.

## Measure tool and worker latency

Use `codex.elapsed` or `claude.elapsed` for end-to-end tool latency. These
measure the native request and result with the same call ID in one session.
Each pair contributes once. Missing and reversed pairs have separate counts.
The total sums calls, including overlap. Use `occupiedMs` for their union.

A Codex command inside a wrapper has its own `execution` row. Its
`reportedMs` can omit startup. Only a matching `item_started` and
`item_completed` give it an `elapsed` value. The older `execution.matched`,
`measured` and `error` compare fields of the command completion itself.
They cannot establish accuracy against an independent clock.

For a worker sample, run `agent-timings --first-tool DISPATCH` in the
worker's first tool call and save its JSON. The marker records when the
command runs, including tool startup. Combine it with the same dispatch's
compact `worker-show --full --json` through stdin. This example keeps the
worker record out of the timing file.

```sh
orca-ide orchestration worker-show --dispatch "$dispatch" --full --json |
  jq -c . | agent-timings .tmp/first-tool.json -
```

`orca.readiness.idle` covers accepted, in-place follow-ups to settled
dispatches. Initial starts, queued inputs, other follow-ups and unknown
routes stay separate from each other and from `reader.wake`. Local start
timing begins at the worker start handler, after any follow-up routing.
Terminal readiness means Orca placed the agent surface. Input readiness
marks the start of brief delivery after the readiness gate. Acceptance
requires an observed turn or permission prompt. A launch carrying its
own brief has no separate input gate timestamp. Older receipts, remote
starts and deferred acknowledgements can lack these times. The report
leaves those gaps open, including a missing first-tool marker.

## Retrieve a completed media job

Use this for a trusted, deterministic producer of a single local file. From the
worktree root, give it an executable path and a JSON request. For example, a
CPU renderer that uses no model can take the following request.

```json
{
  "version": 1,
  "sources": ["assets/scene.json"],
  "tools": ["tools/renderer.lock"],
  "toolVersion": "renderer-3.2",
  "modelRevision": null,
  "seed": 42,
  "quality": "full",
  "parameters": { "width": 1280, "height": 720 },
  "fresh": false,
  "output": ".tmp/render.mkv"
}
```

```sh
mkdir -p .tmp
id=$(agent-job media .tmp/render.log request.json tools/render) || exit
agent-job wait "$id"
agent-job retrieve "$id" request.json tools/render
```

The producer gets the absolute request path in `AGENT_MEDIA_REQUEST`. It takes
no arguments, writes just the finished media bytes to stdout and sends progress
to stderr. It must run in the foreground and exit successfully only after doing
its quality checks. The log and output must be new. Failed jobs can leave a
partial output for inspection, which is ineligible for retrieval.

Declare every source, tool dependency, version and parameter. Use a pinned
40- or 64-digit hexadecimal model revision for a model-backed producer, and
a fixed nonnegative integer or decimal digit string for the seed. Follow the
normal model preflight. Skip reuse when mutable services, unpinned dependencies
or implicit inputs can affect the result. Use relative paths without symlinks,
`.` or `..` components. The request limit is 64 KiB, with 1–64 sources and up
to 64 tool files.

Retrieval prints the path to the original file. It checks the successful job
and local file identities including device, inode, birth time, change time,
modification time and size. It does not read the media payload or run the
producer. The private receipt lasts for this sandbox. Treat it as a local
convenience within a trusted checkout. It cannot attest a file supplied by
another party. A miss exits 1. Set `fresh` to true to make a new job ineligible,
or pass `--fresh` to retrieval to force a miss. For a new render use a new
request, log and output path.

## Prompt cache in child worktrees

Workers in child Orca worktrees are short-lived, so the sandbox's `claude`
wrapper gives them Claude Code's 5-minute prompt cache instead of the 1-hour
cache a subscription gets automatically. When Orca's session, terminal or pane
environment is present, it runs `orca-ide worktree current --json` in the
launch directory, and if the worktree has a `parentWorktreeId` it prepends
`--settings '{"promptCacheTtl":"5m"}'`. Top-level cards, the main checkout,
directories outside Orca and launches without Orca's environment keep the
automatic choice, and a `CLAUDE_CODE_PROMPT_CACHE_TTL` in the environment still
wins. The lookup has a 3-second limit and is skipped on failure. Orca launches
on hosts without the sandbox command run plain `claude` and keep the automatic
TTL. A running session keeps the TTL it started with until it is relaunched or
resumed.

Codex, Antigravity and Grok have no setting for this. Codex sends no prompt
cache lifetime unless a turn asks for its longer `30m` or `12h` options, which
nothing in its CLI or config requests, so it already gets the API's default.

## Chat interface

Codex and Claude can use Orca's **Chat** interface with the same sandbox launch
commands as the CLI interface. The declarative Command is
`~/.orca/nix/bin/orca-sandbox-launch orca-sandbox <agent>`, using Orca's native
literal executable and argv validation. Home Manager installs the portable
wrapper locally; the packaged orcad template installs it at that same
home-relative path on POSIX SSH hosts. The wrapper strips the provenance marker
and keeps the existing Darwin/Linux launcher selection and argument forwarding.
Automatic resume routing is unchanged.

Chat's Codex app-server and Claude stream-json protocols use pipes, without a
TTY. Sandbox setup writes diagnostics to stderr and reserves stdout for the
agent protocol. Chat launches pass the sealed Orca session identity and the
selected `CODEX_HOME` or `CLAUDE_CONFIG_DIR` into the container. That account
directory is mounted writable at the same absolute path so authentication,
transcripts and resume stay with the account Orca selected, and so is the
per-chat scratch directory used for inline artifacts. The rest of Orca's state
is not mounted (see [Orca runtime access](#orca-runtime-access)). Claude's selected authentication environment is forwarded only to
Claude.

Model/account probes may run outside a Git repository. When they supply an
account directory, the launcher gives them a fresh `sandbox-codex-chat` or
`sandbox-claude-chat` instance. OpenCode has no account directory, so its chats
and model listings, which Orca starts with `OPENCODE_CLIENT=acp`, get a
`sandbox-opencode-chat` instance in a folder outside Git, such as the home
folder project. The launcher never falls back to running the agent on the
host. Closing or cancelling the provider process removes its container. Docker
keeps containers running when dockerd restarts, but detaches their launchers, so
a launcher waits up to 30 seconds for dockerd before giving up on the removal.
Each container's `agent-sandbox.launcher` label names its launcher process, and
every launch first removes containers whose launcher has exited: a Codex left
running would keep its conversation locked, and the chat's next turn would fail
with "Another Codex window, terminal or chat has this conversation open".
Steam networks carry the same label, and a launch also removes, in the
background, the unused ones whose launcher has exited. For a network older than
the label it goes by the PIDs in the network's name and in the sandbox's
`launcher.pid`, and leaves a name without a PID alone.
Container badges remain a terminal integration; Chat does not receive terminal
escape sequences.

## Container indicators

The Nix-built Orca carries `terminal-container-indicators.patch`. Each running
container reports its instance name over OSC 777 (`orca-container;name=...`)
from its entrypoint, after setup. The host launcher sends `orca-container;clear`
when it exits, including failed launches. The report travels with that terminal's
output, so another terminal in the same worktree never inherits the badge.

Orca shows a box icon beside that agent's sidebar row, in its terminal tab and
in its pane header. Hovering gives the container name. A tab with split panes
shows a layers icon when its reported environments differ or only some panes
have reported containers. A pane without a report has no container icon; this
does not claim it is running on the host. These are launcher lifecycle reports,
not checks of Claude or Codex permission settings.

Reports survive title changes and renderer reattachment while the owning Orca
runtime remains alive. The patched terminal daemon forwards reports even when
hidden terminal output is thinned. PTY exit drops the renderer's report. Restart
Orca and start fresh agent terminals after rebuilding; existing containers and
unpatched execution hosts do not supply this integration. The direct Linux
`agent-sandbox-exec` launcher is instrumented; other launchers need to emit the
same start/clear reports to show a badge.

## Sandbox displays

The Nix-built Orca also carries `sandbox-display.patch`. While a sandbox's
wayvnc is serving, which `sandbox-display up` starts on demand, Orca shows a
monitor icon beside the container or sandbox icon on the agent's tab, its
sidebar agent row and its dashboard row. Right-clicking the tab, or the
workspace card in the sidebar, gives **Open game stream**, which opens the
sandbox's [`game-stream`](../users/jesse/claude/skills/game-stream/SKILL.md)
owner URL in an Orca browser tab. The page is read-write: the pointer and
keyboard reach the sandbox. Every sandbox serves that page on preview port 8084 from
startup and starts the display, capture and encoder only when the page is
opened with its key, so the menu offers it for a
sandbox whose display isn't serving yet too, without the monitor icon.

Agents start a stream when they judge it useful, and send you its URL with the
sandbox and display it shows and what is on screen. They stop it when you're
done or their task ends.

Terminals are matched by their container report. A Native Chat is matched by
its provider process: the launcher's ancestors include the process Orca
started for the chat, so every chat a shared Codex app-server serves shows the
same display.

How it works:

- The launcher gives each sandbox `/run/user/<uid>/agent-sandbox-display/<container>/`
  on the host, mode `0700`. It holds `launcher.pid`, `instance`, a random
  nonce written on every launch, and `display/`, which the container mounts
  at `/run/agent-display` and nothing else. When that mount exists,
  `sandbox-display` runs wayvnc on `/run/agent-display/vnc.sock` instead of a
  TCP port, and forwards the sandbox's port 5900 to it for VNC clients.
- Orca's main process lists that directory and connects to each `vnc.sock`
  every 4 seconds, only while a window has subscribed. There is no Docker call:
  one `readdir`, one `instance` read, one `lstat` and one local connect per
  sandbox, plus a few
  `/proc/<pid>/stat` reads the first time a sandbox appears. A socket wayvnc
  left behind when it exited refuses the connect, so it shows as not in use.
- The sandbox's game-stream listener writes `{port, token}` to
  `display/game-stream.json` when it starts, and again with a new key on every
  `game-stream stop`. Each scan reads it for serving displays. The launcher
  writes `preview-origins` beside `instance`, outside `display/`: each preview
  port with the host address `AGENT_PREVIEW_URL_<port>` names. **Open game
  stream** builds `<origin>/#<token>` from the two. Each scan, and each click,
  first asks `<origin>/game-stream-id` for the stream's id, the SHA-256 of
  `game-stream:<token>`, and counts the stream as running only when the answer
  matches, so a listener that died, another server on its port or a key
  replaced by `stop` reads **Game stream not running**. Probes run in parallel
  and each gives up after 1.5 seconds however slowly the server answers.

The game stream page:

- Click it, or press F8, to lock the mouse and use the sandbox; F8 or Esc releases it. Every mouse
  button, the wheel and touchpad scrolling go through while it is locked.
- The sandbox's screen takes the size and scale of the page's window and goes back about 30 seconds
  after the last page closes. The size menu also has fixed sizes. The nested Hyprland keeps its own.
- The page draws the pointer itself, so it answers at once, and moves it to where the sandbox says it
  is as soon as it hears. Wherever the screen holds still, it lays a lossless picture over the video,
  so text is as sharp as on the sandbox's own screen, in every browser. **Sharp** turns that off.
- **Clipboard** is off until you turn it on, and the browser remembers it. Paste with the usual keys
  to send this device's text. Text copied in the sandbox comes to this device while the mouse is
  locked, and otherwise waits for a click on a button. Only text, up to 1 MiB.
  What you pasted leaves the sandbox's clipboard when you turn the switch off or close the page.
- Drop files on the page, or use **Files**, to put them in `/tmp/stream-files` in the sandbox, and
  download from there what the agent leaves for you. One file can be 512 MiB and the folder 2 GiB.

Security model:

- The stream's key, in the page's address, covers the screen, input, the clipboard and the files
  folder. The page is plain HTTP on the LAN, as before, so anyone who can read that traffic can read
  those too. `game-stream stop` ends every transfer and changes the key.
- Clipboard text moves only for the page that holds input, and only with its switch on. What was
  copied in the sandbox before that stays there. An app in the sandbox can put any text on this
  device's clipboard while the mouse is locked and the switch is on, so look before you paste into a
  terminal. Text marked as sensitive passes only within 1.5 seconds of a key or click from the page.
- Files need the key in a header, never in the address; a download gets its own address, which works
  once, within a minute. The sandbox takes one plain name per file, with no path, hidden or control
  characters, never replaces a file, follows no links out of the folder and always leaves 10 GiB free
  on the disk. Browsers save downloads and never open them in the page. Logs hold sizes, never names,
  contents or keys. Any file or link the sandbox offers is as untrusted as the sandbox.
- Orca listens on nothing for this. It connects to the display over the Unix
  socket only to see whether it is serving.
- Only Orca's own windows can list displays or open their streams; a page in
  Orca's browser gets nothing.
- **Open game stream** opens nothing the sandbox couldn't already open with
  `orca tab create --url $AGENT_PREVIEW_URL_<port>`: the sandbox chooses only
  a port in 8080-8084 and a key of 16-128 base64url characters, and the
  address comes from the launcher's `preview-origins`, which the container
  can't write. The file is read like the socket: a regular file owned by the
  user, opened with `O_NOFOLLOW`, at most 4 KiB. The key is the stream's own,
  which the sandbox already holds; Orca keeps it only in the tab's URL. No
  port is published and no exposure changes: the stream still serves on the
  sandbox's preview port, as before.
- The container can write `display/`, so Orca connects only to a real socket owned
  by the user there (`lstat`, never following a symlink), and closes it again
  without reading or sending anything.
- Raw VNC stays published on host `127.0.0.1` (`AGENT_SANDBOX_VNC_URL`, a
  `vnc://` address for a VNC client), since browsers can't speak RFB. It has
  no password, so any process of the user's can open it.
- Behind the egress proxy, the sandbox's VNC ports (5900, and 5901 for the
  nested Hyprland) listen on the container's loopback, where the ingress
  sockets deliver them, so other sandboxes on the shared bridge can't open
  them. Without the egress proxy, Docker's port publishing still needs them on
  the bridge address, where other sandboxes on Docker's default network can
  reach them.
