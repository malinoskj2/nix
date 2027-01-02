# Updating Orca

[`pkgs/vendor/orca-ade/`](../pkgs/vendor/orca-ade) builds one stablyai/orca release tag from source against
Electron 45 and `pkgs.unstable`'s Node 24, with the exact pnpm release the tag's `packageManager`
names. It builds the desktop app and the mobile web bundle, but not the paired browser client, whose
packaging check `postPatch` removes from `electron-builder.config.cjs`, so Orca serves no page to
paired browsers. The phone app draws a computer's pages from the bundle that computer serves:
without the `mobileWeb.bundle.v1` capability, which Orca reports only when the bundle is packaged,
it shows "This phone needs a newer Orca there". The bundle is built from `mobile/`, its own pnpm
workspace, so it has its own dependency hash (`mobilePnpmDeps`), and `buildPhase` runs `mobile/`'s
own `postinstall` script before `build:mobile-web`.

## Moving to a release

Before moving it, `nix run .#orca-patch-report -- <version>` applies the patches to that release in
order and lists which apply cleanly, moved (with offset or fuzz) or fail, by hunk; it exits 1 when
any fails. To move it, change `version`, then refresh the source hash, the root and `mobile/`
lockfiles' pnpm dependency hashes and the cargo vendor hash. Set `sourceCommit` to the commit the
tag points at (`git ls-remote https://github.com/stablyai/orca 'refs/tags/v<version>^{}'`): the
build pins official skill installs to it and upstream reads it from a git checkout. Since 1.4.225
every SSH and WSL host runs orcad from a deployment template with prebuilt addons for each remote
target, which only upstream's release pipeline builds, so `passthru.orcadTemplate` extracts it from
the release's amd64 `.deb`; refresh that hash too. Keep `electron_45` and `nodejs_24` on the majors
the release's `package.json` names in `electron` and `engines.node`. Nix supplies Electron's
distribution and headers to the build. Never go below Electron 45.8.2, which has Chromium's
[FileAPI fix for CVE-2026-155242](https://chromium.googlesource.com/chromium/src/+/6b3324ecd7f315b404bf5f08a662db85942cdc9c).
Check `libexec/orca-ade/version` in the built output after an update.

## pnpm

pnpm is the `packageManager` release, which a nixpkgs pnpm can't stand in for: `mobile/`'s lockfile
records the `addMissingPeerTypes` peers that nixpkgs' older pnpm 12 doesn't add, so that pnpm
refuses it as outdated. The build fails when either `package.json` names another pnpm. On
x86_64-linux it is pnpm's own release binary, `@pnpm/exe.linux-x64` from the npm registry, patched
with autoPatchelf; its `hash` is the tarball's npm `integrity`. To move it, change `pnpmVersion`,
check that the `pnpm` package at that version (whose sha512 `packageManager` pins) lists the same
`@pnpm/exe.linux-x64` version in `optionalDependencies`, copy that package's `dist.integrity` from
`https://registry.npmjs.org/@pnpm/exe.linux-x64/<version>`, and run `npm audit signatures` on it to
check its registry signature and its provenance from the pnpm/pnpm tag. It verifies TLS against
`SSL_CERT_FILE` (cacert in the fetchers), else the system store, else Mozilla roots compiled in.
Other systems build it from `pkgs.unstable`'s `generic-rust.nix` with its source and cargo hashes;
its `Cargo.lock` still pins `webpki-roots` 1.0.8, so
[`pnpm-webpki-roots.patch`](../pkgs/vendor/orca-ade/pnpm-webpki-roots.patch) moves it to 1.0.10, as nixpkgs
does for its pnpm 12. Only sqlx depends on that crate, for TLS to database servers, which pnpm's
SQLite store never opens, so the release binary doesn't need it. Drop the patch once a pnpm release
locks 1.0.10 or newer, and the source build once `pkgs.unstable.pnpm_12` reaches the
`packageManager` version. The Vulkan transcription backend also needs `vulkan-loader` during ELF
fixup; discard Koffi's bundled musl variant on these glibc systems.

## Tests in the build

The package build runs the sandbox launch, container indicator, theme and runtime tests before
packaging. Tests the patches add on their own go in `nix-` files, so upstream can move or rewrite
its own test files freely. Build the configured Home Manager package as well as the default package
to check declarative settings and plugins.

## Catppuccin theme and `catppuccin-security.patch`

Maintain the data-only [`catppuccin/`](../pkgs/vendor/orca-ade/catppuccin) theme plugin. Its public app
tokens and TextMate `tokenColors` cover the app, editor and Markdown; validate with `orca plugin
validate pkgs/vendor/orca-ade/catppuccin --json` against the pinned release. Native `pluginAppThemeDark`
and `editorThemeDark` select it, while the terminal keeps its built-in Catppuccin Mocha palette.
Protected trust and approval colors remain in the narrowly scoped
[`catppuccin-security.patch`](../pkgs/vendor/orca-ade/catppuccin-security.patch). Public themes cannot
override private status/title colors, Monaco's individual widget/find colors, or force a sidebar
surface over a saved Match terminal or Tinted preference; these now follow upstream behavior. Nix
syntax's custom grammar patch was removed without a replacement.

## `glass-titlebar.patch`

Rebase [`glass-titlebar.patch`](../pkgs/vendor/orca-ade/glass-titlebar.patch) when Orca changes its top-bar
layout. It relies on the `windowMaterial = "translucent"` setting in
[`features/desktop.nix`](../users/jesse/features/desktop.nix) for an alpha-capable window, and keeps
that material on for Linux in `resolveWindowMaterial`, which upstream turns off unless terminals are
translucent; confirm only the titlebar band shows compositor blur. That band is
`--app-header-height`, 36px unless Linux tiling window mode shrinks it to the tab row. Since
1.4.292's tab and pane redesign (#57460), split tab groups get the glass only on the strips along
the window's top edge (`isTopEdge`), and the right sidebar's panel keeps `bg-app-canvas` below its
glass header. Since 1.4.310 a bot, project, workspace or tab can open in its own window:
`app-window-factory.ts` gives those full windows the same `resolveWindowMaterial` and renderer, so
they get the glass too, and companion windows stay opaque; check a popped-out window's titlebar as
well as the main one's.

## `claude-hooks.patch`

Rebase [`claude-hooks.patch`](../pkgs/vendor/orca-ade/claude-hooks.patch): it keeps Orca out of the
Nix-managed `~/.claude/settings.json` by writing its hooks to
`~/.orca/agent-hooks/claude-settings.json` and passing that file with `--settings`. Claude account
profiles, each with its own `CLAUDE_CONFIG_DIR`, share that file. Over SSH it writes the same file
on the remote, which the agent sandbox's `claude` wrapper loads; the remote's orcad comes unpatched
from the template, so it doesn't add the flag itself. Upstream Claude launches move often, so check
every one still gets the flag, not just the build. Since 1.4.320 a new profile installs no agent
hooks until someone chooses in the app, and each agent has its own switch; the patch follows both,
and keeps the flag on terminals opened while that choice is pending. Upstream's tests that expect
`ORCA_CLAUDE_HOOK_PLUGIN_DIR` (`claude-sideload-gate`, `plugin-agent-hook-consent`) fail against it
by design.

## `pending-below-main.patch`

Rebase [`pending-below-main.patch`](../pkgs/vendor/orca-ade/pending-below-main.patch), which puts a
workspace being created below its project's main worktree instead of above it.

## `approved-plugins.patch`

Rebase [`approved-plugins.patch`](../pkgs/vendor/orca-ade/approved-plugins.patch), which treats the plugins
in `approvedPlugins` as consented.

## `bot-roles.patch`

Rebase [`bot-roles.patch`](../pkgs/vendor/orca-ade/bot-roles.patch), which adds a bot's role (Manager,
Reviewer, Quality Assurance, Operations or Researcher), chosen in the bot's settings and shown in
smaller, dim italics after its name on the Bots sidebar's cards and search results, the bot panel's
header and the settings card. A role that doesn't fit whole is hidden, never truncated, and moves to
the name's tooltip. Since 1.4.320 a sidebar row's name sits in upstream's `BotRowText`, whose hover
controls fade over the row's end without taking width, so check a role neither appears nor hides on
hover when Orca changes that row. The patch also moves `applyBotMemberUpdates` into
`bot-member-capacity.ts` to keep `bots-params.ts` under upstream's line limit. It is saved as `role`
on the bot in Orca's profile and in the home's `bot.json`; a missing or unknown role reads as none.
An upstream build drops the field when it next saves the bot, so check the roles survive an upgrade.

## `bot-note.patch`

Rebase [`bot-note.patch`](../pkgs/vendor/orca-ade/bot-note.patch), which adds `orchestration send --type
note`: information from a bot to another bot (or another of its own chats) that Orca delivers to
that chat as a status, instead of recording it on an item as a bot's `--type status` is. It wants no
answer, so it is never counted as unanswered and brings no notice back. Like a status, it is refused
while the other bot waits on the sender's answer, and it goes only to a bot on this computer. It
changes no schema: the message and its bot request are stored as `status`, so an upstream build
reads them as delivered information. Its test, `nix-bot-note.test.ts`, also checks that a plain bot
status is still recorded on an item; if upstream adds its own note-like type, drop the patch and
point the rules in [`agent-team.md`](../users/jesse/claude/rules/agent-team.md) at it.

## `bot-question-background-wait.patch`

Rebase [`bot-question-background-wait.patch`](../pkgs/vendor/orca-ade/bot-question-background-wait.patch):
a chat whose turn ended cleanly while its own background tasks or subagents run keeps the questions
it took, so the question reconciler (`mailbox/questions/`) doesn't tell the asker "ended its turn
without answering" until that work ends and the agent's own wake turn, if one comes, ends
unanswered. The asking chat's request card shows the work meanwhile and rereads the question every
five seconds until it settles. If upstream moves the reconciler's party reads or chat status rows,
follow them.

## `bot-question-nudge.patch`

Rebase [`bot-question-nudge.patch`](../pkgs/vendor/orca-ade/bot-question-nudge.patch) after
`bot-question-background-wait.patch`: when a bot's chat ends a successful turn on a question it
took, with nothing left running and a mailbox Orca can deliver to, the reconciler first sends that
chat one status from `orca:question-nudge` naming the question and how to answer it, and tells the
asker only after the woken turn also ends unanswered, worded as such once the bot read the reminder.
A cancelled, failed or unreadable turn is told at once. The reminder's payload names the question,
so its banner's reply hint answers the question rather than the reminder; if upstream changes how
`message-formatting.ts` picks the reply id, follow it. The reminder's thread,
`question-nudge:<message id>`, records that it was sent, so a question is reminded at most once,
across restarts too. Handoffs, group questions and questions passed on to another chat of the same
bot are told as before.

## `host-git-guard.patch`

Rebase [`host-git-guard.patch`](../pkgs/vendor/orca-ade/host-git-guard.patch), which sends Orca's `git`,
`gh` and `glab` through the [host Git wrapper](agent-sandbox-orca.md#orcas-own-git-on-the-host), and
check that no new code spawns them without `resolveCommand` in `wsl-command-resolution.ts`: `rg -n
"(spawn|execFile)(Sync)?\(\s*'(git|gh|glab)'" src --glob '!*.test*' --glob '!*.spec.ts' --glob
'!*-ssh-shim.cjs'` should list nothing. A new Git option that runs a program goes in
[`orca-host-git`](../pkgs/cli/orca-host-git) and `test-host-git.sh`. The wrapper runs `pkgs.unstable.git`, since it switches hooks off per event, which
needs Git 2.56; after a Git update, compare `EVENTS` in `trusted.blood` with githooks(5) and check new
commands against its host list, which must only hold commands that need the network or the
credential helpers and never read attributes, format commits or start help. The jail hides worktrees
outside the repository, so also check that no newly jailed command prunes or repairs other
worktrees; the wrapper skips `worktree prune`, `gc` and `maintenance`, and turns off automatic
housekeeping everywhere. A new subcommand that starts gc or maintenance needs the same treatment. In
`~/nix` the wrapper relies on Git listing the ref a symbolic ref leads to, not the symbolic ref, in
the `reference-transaction` hook's `prepared` input, and on a new per-worktree ref namespace being
added to its `ref-guard.sh`; the test's redirected commits fail if either changes. The jail is
bubblewrap, at least 0.9 for `--bind-fd`, so `checks.orca-host-git` runs it in the build.

## Default base branches

Native per-repository `orca repo set-base-ref` replaces the automatic local-default fallback patch:
`orca.localBaseRefs` seeds `main` only for an existing local `/home/jesse/nix` repo with no
persisted choice and an existing local branch. Custom choices, remote repos and other paths are
untouched; a state marker preserves later resets to inherited defaults. New repos and stale refs use
upstream fallback behavior rather than automatically preferring their local default.

## `sandbox-display.patch`

Rebase [`sandbox-display.patch`](../pkgs/vendor/orca-ade/sandbox-display.patch), which shows a sandbox's
serving display on its tabs and agent rows and opens its game stream ([Sandbox
displays](agent-sandbox-orca.md#sandbox-displays)). It records a chat's provider pid beside
`noteAgentProcessChat`, so follow that call if upstream moves it, and check that the icon and **Open
game stream** still appear for a sandboxed terminal and a sandboxed Native Chat after
`sandbox-display up`, that the item opens the sandbox's stream page, and opens it with the new key
after `game-stream stop`, and that a sandbox without a display offers it without the icon. It goes
last but one, since it edits files earlier patches add.

## `antigravity-sandbox-chat.patch`

Rebase [`antigravity-sandbox-chat.patch`](../pkgs/vendor/orca-ade/antigravity-sandbox-chat.patch) after
`sandbox-display.patch`. Since 1.4.314 (#71397) upstream honors the Command setting for Antigravity,
which would send model listings, version probes and sign-in through the sandbox override too; the
patch puts back the spec's `ignoreAgentCommandSetting` (and its `agy acp` Settings entry), so every
Antigravity launch starts host `agy acp` unless the patch runs it sandboxed, and upstream's
`acp-launch-command.test.ts` override case fails against it by design. The patch runs a chat whose
launch is marked sandboxed through its sandbox Command, and refuses one it can't run there (an API
key or Agent Platform account, which use a home under Orca's profile) rather than start it on the
host, as it does a chat whose record says sandboxed but whose launch no longer is. Since 1.4.295
upstream gives every chat its own `agy acp` and its own store slot, `<Orca state>/agy-sessions/<hash
of the chat id>`, passed as `--gemini-dir` and `--app-data-dir`, so concurrent chats never share a
writable store. Its slot preparation copies the host's agy sign-in into the slot and moves the
host's conversations there, which would put the host login in a sandbox, so a sandboxed chat skips
it and can't be copied: the patch passes the same slot as `AGENT_SANDBOX_AGY_HOME`, and the sandbox
launcher checks it, copies the sandbox home's sign-in and settings in, links that home's
`plugin_data`, `mcp` and `skills`, and mounts it at the same path, so Orca reads the chat's
conversation where agy writes it. A sandboxed chat is never named by host agy, and its slash
commands are never listed at rest, since both would open host agy on the chat's prompt or worktree.
Host bots' chats keep the host agy, with upstream's slot preparation, through `hostBotCommands`. If
upstream adds another launch path for Antigravity chats, changes the slot layout
(`antigravity-session-store.ts`), or adds another host agy run over a chat's prompt or folder,
follow it; check that two Antigravity chats in one project run at once in that project's sandbox,
each with its own slot, both reopen with their history, and a Tohru chat runs on the host.

## `codex-model-list.patch`

Rebase [`codex-model-list.patch`](../pkgs/vendor/orca-ade/codex-model-list.patch) last but one: a
terminal-backed native Codex chat only asks for models when Codex's catalog has a `listModels`,
which upstream's lacks, so its picker shows only the release's seed. The patch adds a placeholder
one: only its presence counts, and the listing itself is main's app-server `model/list` discovery
(`codex-model-list-discovery.ts`, also behind the commit-message picker), run through the chat's own
command (the sandbox's `codex` and account on `home`). The listing then decides which models appear,
and each gets the reasoning efforts it advertises, keeping only ids that are safe as a `-c
model_reasoning_effort=` value. Refresh the seed's models from `codex debug models` when Codex
moves; if upstream adds a Codex listing of its own, drop the patch.

## `codex-model-settings.patch`

Rebase [`codex-model-settings.patch`](../pkgs/vendor/orca-ade/codex-model-settings.patch) after
`codex-model-list.patch`: `openCodexThread` puts `codexModelSettings` for the launch's model under
the thread config of `thread/start` and `thread/resume` (see Codex in [Pins outside `flake.lock`](updating.md#pins-outside-flakelock)). If upstream opens Chat
threads somewhere else, follow it.

## `bot-group-natural-settings.patch`

Rebase [`bot-group-natural-settings.patch`](../pkgs/vendor/orca-ade/bot-group-natural-settings.patch) after
`codex-model-settings.patch`. It adds Natural, a bot group reply mode (`replyMode.kind` `natural`,
with the room's `naturalMaxReplies`, 1 to 32 and 4 when absent), to the record and RPC schemas,
persistence, the desktop reply picker and members dialog and the phone's replies sheet, and gives
each bot participation settings (`participationModel`, `auto` or a listed model, and
`participationEffort`). Rooms and bots saved without these fields read as before; an upstream build
drops them when it next saves one. To keep upstream's files under their line limits, the members
dialog's reply controls live in `BotGroupReplySettings.tsx`, the Replies label in
`bot-group-audience-label.ts` (re-exported from `bot-group-mentions.ts`), and the update and create
helpers in `bot-participation-updates.ts` and `bot-group-reply-settings.ts`.

## `bot-group-participation.patch`

Rebase [`bot-group-participation.patch`](../pkgs/vendor/orca-ade/bot-group-participation.patch) after
`bot-group-natural-settings.patch`. It adds the participation adapter
(`bot-group-participation*.ts`), which asks one bot's own harness, on its own account, for a
decision with a cheap model: the bot's `participationModel`, else the cheapest its account lists.
Every run is tool-free and keeps no session: Claude with `--tools ""`, `--strict-mcp-config` and
`--no-session-persistence`; Codex `exec --ephemeral -s read-only` with the shell, web, apps,
plugins, hooks, subagents, memories, memory import and every MCP server its `mcp list` names turned
off; host Antigravity in print mode with a strict, deny-all `--settings`. Each runs from an empty
temporary folder with Orca's hooks off, and the prompt carries the room as fenced, untrusted text
and only the bot's public name and role, never its home's `SOUL.md`, memory or other files. Any
failure, timeout, malformed answer or unsupported route is a `pass`. Antigravity runs only on the
agy releases in `ANTIGRAVITY_VERIFIED_VERSIONS` (1.5.28, 1.6.2, 1.6.3 and 1.6.8), probed with
`--version` once per command; another release passes. A run whose stream's `init` event reports another
`permission_mode` than `strict`, or another model than the one asked for, is discarded, and the
answer is read from the result's `structured_output`, since those releases repeat it in `response`.
Auto picks a Flash or Lite model when the account lists one; consumer agy sign-ins list none, so it
takes Gemini 4 Hydrogen, the model agy runs its own command review on, at its lowest level
(`gemini-4-hydrogen-low`), and never Neon, Carbon, Helium, an Orchestrator, Claude or a `high` or
higher level. An explicit `participationModel` for an agy bot must be listed by the bot's cached
`agy models`, or be a family it lists levels of. agy refuses a model the account lacks instead of
falling back. Pi and OMP run on the host only; sandboxed, they always pass. OpenCode and OpenCode 2
have no route, on the host or in a sandbox: they always pass without starting anything, and the bot
settings hide the participation model and effort of a bot whose harness has no route. Sandboxed
Claude, Codex and Antigravity decisions pass `ORCA_BOT_PARTICIPATION=1` from the empty folder
outside Git, which `agent-sandbox-exec` routes through `agent-sandbox --participation` for both
system-default and managed `CLAUDE_CONFIG_DIR`/`CODEX_HOME` accounts in a minimal,
seccomp-restricted ephemeral container without workspace mounts or `--dangerously-*` flags. For agy
its home holds only the sandbox's `antigravity-oauth-token`: no settings, MCP servers, plugins,
skills or conversations. `ANTIGRAVITY_SANDBOX_VERIFIED_VERSIONS` lists the releases checked live
there, with that login and without the bypass flag, to refuse every file write, command and file
read; add a release only after repeating that check; native host bots match `nixHostBotCommands` via
canonical `folderWorkspaceKey(bot.folderWorkspaceId)` and run directly on the host. A CLI that drops
or renames one of these flags fails the run, which is a `pass`, so after Claude, Codex or agy move,
check a decision still runs.

## `bot-group-natural-coordinator.patch`

Rebase [`bot-group-natural-coordinator.patch`](../pkgs/vendor/orca-ade/bot-group-natural-coordinator.patch)
last. In a Natural room a person's post reserves no turns up front: the coordinator
(`bot-group-natural-*.ts`) asks each eligible local member for a short participation decision
(`answer`, `listen` or `pass`, an interest from 0 to 100 and `canWait`) through the participation
adapter, which `bot-group-natural-participation.ts` gives Orca's settings, bots, the account
environment its chats launch with, the model list cached for the bot's member session, secret-free
outcome diagnostics (`onOutcome`) and a 12 s limit under the coordinator's 14 s, then lets one bot
at a time speak through its ordinary member session and model. Bots the post mentions skip the bids
and go first, bots a speaker mentions go next, then the highest bid, ties going to the bot that
spoke least recently and then to the lowest bot id. A bot whose harness has no participation route,
such as OpenCode, never volunteers but still answers when mentioned. After each visible reply it
asks again only a few waiting candidates. Each post gets a bounded number of turns and decision
calls (see the reply budget patch below); a newer post, a stop, a mode change, a removed bot or a
failed session ends or skips the current cycle, and its late bids and replies are dropped. Paused,
remote and stopped members never bid. The patch hooks upstream's post path
(`bot-group-delivery.ts`), turn settlement (`bot-group-latest.ts`), request failures
(`bot-turn-ended.ts`), the runtime's update, delete and remove-bot methods and a new
`appendBotGroupTurn` store method. If upstream moves any of these, follow it, and check that the
All, Mentions and single-bot modes still reserve every turn when the post is stored. A `/compact`
post is a command, not a conversation: it reserves a turn for exactly the bots it names in every
mode, starts no Natural cycle and stays out of the bids' history. A turn whose cut-off answer Orca
continues settles only once the answer ends.

## `bot-group-natural-participation-history.patch`

Rebase
[`bot-group-natural-participation-history.patch`](../pkgs/vendor/orca-ade/bot-group-natural-participation-history.patch)
after `bot-group-natural-coordinator.patch`. It keeps per-bot Natural participation history in each
local bot's own `PARTICIPATION.md` (separate from `MEMORY.md`), retaining the 50 most recent
exchanges per room and archiving older exchanges durably before pruning under
`participation/archive/<stable-room-id>/YYYY-MM.md` with symlink, ownership and path-traversal
guards. It injects a compact bounded untrusted recent summary for that bot and room on speaker wake
and participation decisions (never from archives, other rooms or non-Natural modes), excludes that
block from mention scanning and nightly `MEMORY.md` tidy-up, and adds message/operation IDs to room
history context so a bot can correlate its log entries to room messages without altering voting
policy or enabling unsupported harnesses.

## `bot-group-natural-reply-budget.patch`

Rebase
[`bot-group-natural-reply-budget.patch`](../pkgs/vendor/orca-ade/bot-group-natural-reply-budget.patch)
after `bot-group-natural-participation-history.patch`. Only visible replies spend
`naturalMaxReplies`; silent (`NO_REPLY`), failed, timed-out and stopped turns spend a separate
attempt budget of twice that, and a bot that went silent or failed gets no further turn in that
cycle, so one post never wakes models in a loop. A winning bid is spent when its turn starts: the
bot can win again only with a fresh decision after someone else speaks, and among bids, bots that
haven't spoken in the cycle go before repeat speakers, then interest, urgency, recency and bot id.
Mentions keep their precedence. The participation log's `outcomeCode` for an unselected volunteer
names the budget that ended the cycle (`reply_budget_exhausted` or `attempt_budget_exhausted`). Its
test, `nix-bot-group-natural-reply-budget.test.ts`, replays a six-member room where two bots had
already answered and a third still wanted to.

## `bot-group-natural-voluntary-bids.patch`

Rebase
[`bot-group-natural-voluntary-bids.patch`](../pkgs/vendor/orca-ade/bot-group-natural-voluntary-bids.patch)
after `bot-group-natural-reply-budget.patch`. A voluntary bid needs a minimum interest that rises
with the visible replies the post already has: 50, 60, 70, 80, 90 and 90, inclusive, for the first
to the sixth, and 90 after that. Silent and failed turns don't raise it. A post that plainly asks to
hear from each member (`asksEveryMember`, English patterns; greetings, "you guys" and "what do you
all think" don't count) uses a flat 40, and members may still pass. The decision also carries
`contribution`, one public sentence on what the bot would add, and `duplicate`, the model's own
judgement against the post's visible answers so far, which the same call gets bounded, as
`<untrusted_current_answers>`. Empty, generic, echoed and repeated contributions are refused at any
score; the text checks refuse only near-verbatim repeats, so paraphrases depend on `duplicate`. A
bid counts only at the reply count it was made at: after each visible reply the coordinator asks
waiting bots again, a few at a time and within the same decision budget, until one passes. Mentions
skip all of this. The room's reply cap still applies, and its default stays 4. The patch also
ignores a member chat's cached model list when that chat runs on another harness than the bot, as it
does after the bot's harness is changed: a Codex list has no Haiku, which read as
`no_verified_inexpensive_model`. Neither log holds contribution or chat text: `PARTICIPATION.md`
records each decision's `threshold`, `roundtable` and rejection `reason` (`low_score`,
`empty_contribution`, `echoed_contribution` or `duplicate_contribution`) and each visible turn's
`replyNumber`, and `logs/main.trace.ndjson` gets a `botGroups.naturalBid` span per decision and one
`botGroups.naturalCycle` span per post. To list the ordinary posts that reached a fifth or sixth
voluntary reply, leaving out roundtables, posts that asked for a number of replies and any post with
a mention-driven reply: `jq -c 'select(.name == "botGroups.naturalCycle") | .attributes |
select((.roundtable | not) and (.requestedReplies | not) and .bidReplyCount >= 5 and .bidReplyCount
== .visibleReplyCount) | {rootMessageId, bidReplyCount, endReason}' main.trace.ndjson*` (the trace
rotates, so also read the older files). An Orca build without this patch drops history exchanges
that hold the new fields when it next rewrites `PARTICIPATION.md`.

## `bot-group-natural-unavailable.patch`

Rebase [`bot-group-natural-unavailable.patch`](../pkgs/vendor/orca-ade/bot-group-natural-unavailable.patch)
after `bot-group-natural-voluntary-bids.patch`. A member whose room session can't start a turn now
neither bids nor gets the floor: its last turn hit a usage limit that hasn't reset (a limit without
a reset time counts for 15 minutes), its last turn failed signed out in the past 10 minutes, or an
earlier message still waits in its queue. This is read from the session's journal
(`bot-group-natural-availability-read.ts`), whose queue pause `room: 'waits'` says Orca holds every
new post until the reset; a session that can't be read within 3 s counts as available. A turn taken
only as a queued card has 10 s to start (`queuedTurnGraceMs`); then the coordinator withdraws the
card, gives the attempt back and passes the floor to the next accepted bid. A turn that started
keeps the full three minutes. The member's row under the post says why, such as `Unavailable: out of
usage until 8:27 PM.`, and isn't repeated while its newest row in the room already says so. A person
who mentions a member out of usage until a known time is told so at once, every time; a mentioned
member that is only busy keeps the question and answers later without holding the floor.
Automations' turns never hold the floor and stay queued. If upstream changes
`queuedMessages.pauses()`, `usageLimitCut` or how a card is withdrawn, follow it: a failed read
turns the check off silently, which `nix-bot-group-natural-availability-read.test.ts` catches by
running it on a real journal.

## `bot-group-natural-reply-request.patch`

Rebase
[`bot-group-natural-reply-request.patch`](../pkgs/vendor/orca-ade/bot-group-natural-reply-request.patch)
after `bot-group-natural-unavailable.patch`. A post that mentions nobody and plainly asks for a
number of replies ("2 replies please", "can two of you say something"; English patterns in
`bot-group-natural-reply-request.ts`) sets the number of voluntary replies: each comes from a
different member, scores only rank who is willing, and bidding stops at the count, or at Max replies
or the attempt and decision budgets if those come first. The bid prompt and the chosen member's turn
both say how many replies were asked for. When the post only wants a check-in (a roll call, a test,
"say hi"), a short line that repeats another's still counts, and members that chose `listen` fill
seats no volunteer takes. A `pass` is never overridden, and a counted question keeps the duplicate
checks. The `botGroups.naturalCycle` span has `requestedReplies` and `checkIn`, and a cycle that
reached its count has the `budgetStop` code `requested_replies_met`. Counts already reported ("we
had two replies"), quoted, or of anything else are ignored, so extend the test's list of phrases
with any pattern.

## `bot-group-natural-saved-agent.patch`

Rebase [`bot-group-natural-saved-agent.patch`](../pkgs/vendor/orca-ade/bot-group-natural-saved-agent.patch)
after `bot-group-natural-reply-request.patch`. Since 1.4.324 a room session moves to its bot's newly
saved agent at its next turn, even past the old agent's usage limit, so while such a move is due
(`resolveDefaultTargetSelection`) the availability check ignores that limit. Without this, a Natural
room would give the bot no turn to move on until the old limit reset.

## `bot-group-chat-guidance.patch`

Rebase [`bot-group-chat-guidance.patch`](../pkgs/vendor/orca-ade/bot-group-chat-guidance.patch) after every
other bot group patch. It puts the body of the
[`group-chat`](../users/jesse/claude/skills/group-chat/SKILL.md) skill in every group-room turn,
between the room header and the quoted history, and never in a bot's own chats. It is marked as
quoted, and Tidy-up strips it, so memory never reads it as the owner's words. For the rooms in
`orca.claudeFirstReplies`, keyed by group ID
([`features/personal.nix`](../users/jesse/features/personal.nix): Dragon Squad, on `sonnet` at
`low`), a Natural cycle also gives the turns before a post's first visible reply to a second session
of the chosen member: a Claude chat in the same bot's home, so it has that bot's instructions, soul,
memory and permissions whatever harness the bot uses. It is started at rest on the member's first
such turn, one per room and thread, and saved on the member as `firstReplySessionId`, its ID
starting `bot-group-member-first-`. The member's own session, its model, conversation and background
work are never touched. Each of the two is told what the other said, on history lines marked
`yours`. A first reply that needs real work ends with the bot's own @name, which gives that bot the
next turn in its own session, even with the reply budget spent, so its worker is started from there
and reports back there. A worker the light session starts anyway reports to it, in the same room or
thread. When the account's list lacks the model and effort, or the session can't start, is out of
usage or busy, the bot's own session answers, with a warning in the log. A failed light reply passes
to the next bidder on the light model, or for a bot a person named, to its own session; two failures
in a row turn routing off in that room for an hour. The `botGroups.naturalCycle` span's
`firstReplyRoute` says `routed` or why not. Code that looks up a member by session goes through
`botGroupSeats`, `botGroupMemberHolds` or `botGroupRoomMembers`: check new upstream reads of
`member.sessionId`. The bot's default harness and launch edits must keep skipping these sessions
(`createBotDefaultTargetResolver`, `syncGroupSeats`), or a Codex bot's would switch to Codex on its
next turn. An upstream build drops `firstReplySessionId` when it next saves the group, leaving those
chats idle in the bots' homes.

## `bot-group-natural-reply-target.patch`

Rebase
[`bot-group-natural-reply-target.patch`](../pkgs/vendor/orca-ade/bot-group-natural-reply-target.patch)
after `bot-group-chat-guidance.patch`. A post that @mentions nobody but opens by speaking to a
member by name, or by quoting one bot's recent words, goes straight to that member without bids, as
an @mention does. The name rule is narrow (English patterns in `bot-group-natural-reply-target.ts`):
a post that also invites others, only talks about the member, or asks for a number of replies still
opens to bids. When the target can't take its turn, or its turn fails, the post opens to bids once.
A target that stays silent or is stopped has answered for itself, so nobody else is asked. The
`botGroups.naturalCycle` span has `replyTarget` (`named` or `quoted`) and `replyTargetFellBack`.

## `bot-group-natural-recipient.patch`

Rebase [`bot-group-natural-recipient.patch`](../pkgs/vendor/orca-ade/bot-group-natural-recipient.patch)
after `bot-group-chat-guidance.patch`. A bid also says who the post is for, in the same call:
`recipient` (a member's name, `open` or `ambiguous`) and `confidence` (0 to 100). A bid without
them, or with a malformed one, still counts on the rest. The coordinator only uses `recipient` to
order bids of equal interest: the bot that says the post is for itself first, one that says it is
for another member last, and among several that each claim it, the one that spoke last. The
`botGroups.naturalBid` span has `recipient` (a bot ID, `open` or `ambiguous`) and
`recipientConfidence`; `PARTICIPATION.md` has neither, so dropping the patch loses no history.

## `bot-group-natural-rerun-filter.patch`

Rebase
[`bot-group-natural-rerun-filter.patch`](../pkgs/vendor/orca-ade/bot-group-natural-rerun-filter.patch)
after `bot-group-chat-guidance.patch`. After a visible reply the coordinator asks again only the
members whose last bid was accepted. One that chose to listen, or missed the bar, isn't asked as the
bar rises, unless the post asks to hear from each member or for a number of replies.

## `bot-group-natural-bid-concurrency.patch`

Rebase
[`bot-group-natural-bid-concurrency.patch`](../pkgs/vendor/orca-ade/bot-group-natural-bid-concurrency.patch)
after `bot-group-chat-guidance.patch`. It asks six members for bids at once instead of four, so
nobody in a room of six waits for a slot. Drop it if the participation log starts showing timeouts
or refused bids.

## `bot-group-natural-openers.patch`

Rebase [`bot-group-natural-openers.patch`](../pkgs/vendor/orca-ade/bot-group-natural-openers.patch) after
`bot-group-natural-bid-concurrency.patch`. When an automation runs in a Natural room and its turn
ends with a visible reply, that reply opens one cycle for the other members, with the same
thresholds, reply cap and budgets as a person's post. Bidders and speakers see the reply as that
bot's words, never the automation's instructions. Its author doesn't bid until another member has
answered. A member the reply names or @mentions goes first, and then the rest bid. Answers run on
the members' own sessions, not the first-reply ones, as nobody is waiting. A run that ends silent,
failed or stopped opens nothing, nor does one recovered after a restart, and a person's newer post
keeps the floor. Answers sit on the automation's post, so each stored turn has
`answersOpenerOperationId`: without it a turn there is the run's own, and delivery refuses it once
the run has ended. Every automation that posts in a Natural room does this, reports included. The
`botGroups.naturalCycle` span has `opener`.

## `bot-group-natural-opener-bar.patch`

Rebase [`bot-group-natural-opener-bar.patch`](../pkgs/vendor/orca-ade/bot-group-natural-opener-bar.patch)
after `bot-group-natural-openers.patch`. The first voluntary reply to an opener needs an interest of
40 and the second 50, before the random offset, instead of 50 and 60, so an opener usually gets an
answer. Later replies use the bars of a person's post.

## `bot-group-natural-bid-notice.patch`

Rebase [`bot-group-natural-bid-notice.patch`](../pkgs/vendor/orca-ade/bot-group-natural-bid-notice.patch)
after `bot-group-natural-opener-bar.patch`. Under a person's unanswered post in a Natural room, the
desktop says that the bots are deciding, that none had anything to add, or, when a bid failed or a
member couldn't be asked, that some or all couldn't. Upstream's "No bot was asked" stays in other
rooms and under a command that names nobody. `bots.groups.read` returns this as `bidNotices`, kept
in memory only, so after a restart those posts have no line. The phone app shows no line.

## `bot-group-natural-waiting-mentions.patch`

Rebase
[`bot-group-natural-waiting-mentions.patch`](../pkgs/vendor/orca-ade/bot-group-natural-waiting-mentions.patch)
after `bot-group-natural-bid-notice.patch`. A first reply's hand-over to the bot's own session, and
a bot's @mention, no longer lose their queued card after the 10 s grace because the member is busy.
They give up the floor and wait up to 15 minutes (`queuedMentionLimitMs`). The card is withdrawn,
and the turn's row says why, when that runs out, when the member runs out of usage or is signed out,
or when a person posts something newer. Stop takes it back as before. Bids and posts that only name
a member still pass the floor on after the grace, and a person's own @mention still waits without a
limit. The wait is kept in memory, so after a restart the card stays queued without a limit. A late
answer's own @mentions wake nobody.

## `bot-group-natural-first-refusal.patch`

Rebase
[`bot-group-natural-first-refusal.patch`](../pkgs/vendor/orca-ade/bot-group-natural-first-refusal.patch)
after `bot-group-natural-waiting-mentions.patch`. This patch and the four after it are on trial.
Each room listed in `orca.naturalBehaviors`, by group ID, turns on `firstRefusal`, `overlap`,
`deferral` or `transcriptLinks` for itself, and every other room bids as before. To stop one, set it
to false, rebuild and restart Orca. They write no new fields to saved rooms or `PARTICIPATION.md`,
so dropping a patch loses nothing. With `firstRefusal`, the member an untagged post is for gets the
first turn, if its own bid was accepted. The first bids decide who that is: at least two other
members, and two thirds of those with an opinion, must name it with a confidence of 50 or more. A
bot's own claim counts only in a room of two. When it passes, can't speak or its turn comes to
nothing, the standing bids decide, and it isn't offered again for that post. Reply targets, openers,
roundtables and requested counts skip this. It makes no extra call. The `botGroups.naturalCycle`
span has `inferredRecipient`, `inferredRecipientWitnesses`, `inferredRecipientOpinions`,
`firstRefusal` (`answered`, `unanswered`, `declined` or `unavailable`) and
`firstRefusalChangedSpeaker`.

## `bot-group-natural-similarity.patch`

Rebase [`bot-group-natural-similarity.patch`](../pkgs/vendor/orca-ade/bot-group-natural-similarity.patch)
after `bot-group-natural-first-refusal.patch`. It does nothing by itself: it is the word comparison
the overlap, deferral and replay patches use, so drop those first. A point counts as already made
only when one to three sentences in a row have all its words, in any order and inflection, and no
negation, contrast or reversed comparison sets the two apart. A paraphrase still depends on the
bidder's own `duplicate`.

## `bot-group-natural-overlap.patch`

Rebase [`bot-group-natural-overlap.patch`](../pkgs/vendor/orca-ade/bot-group-natural-overlap.patch) after
`bot-group-natural-similarity.patch`. With `overlap`, a pending bid whose point a visible reply
already makes is dropped without asking its bot again. Of pending bids that look alike, only the
strongest is asked again, and the others wait until it is settled. Roundtables and requested counts
skip this. The cycle span has `overlapDroppedCount` and `overlapHeldCount`.

## `bot-group-natural-deferral.patch`

Rebase [`bot-group-natural-deferral.patch`](../pkgs/vendor/orca-ade/bot-group-natural-deferral.patch) after
`bot-group-natural-similarity.patch`. With `deferral`, Orca keeps in memory the point of a bid that
got no turn, or that only missed the bar. The bot sees it again in its bid on a person's later post
about the same thing. Also, when a visible reply comes back to the point of a bot that missed the
bar, that bot is asked once more, at most one per post and within the usual budgets. That is the
only extra call any of these patches makes. A point is forgotten after 15 minutes, more than two
later posts or two reminders, once someone makes it, once its bot gets a turn or lets it go, and on
Stop. Nothing is posted or scheduled for it. The cycle span has `heldPointCount`,
`heldPointTurnCount`, `heldPointExpiredCount`, `heldPointAnsweredCount` and `heldPointReturned`, and
the `botGroups.naturalBid` span has `heldPoint`.

## `bot-group-natural-transcript-links.patch`

Rebase
[`bot-group-natural-transcript-links.patch`](../pkgs/vendor/orca-ade/bot-group-natural-transcript-links.patch)
after `bot-group-natural-waiting-mentions.patch`. With `transcriptLinks`, the recent messages a
bidder reads also say whose message each one answered and whom it @mentioned.

## `bot-group-natural-replay.patch`

Rebase [`bot-group-natural-replay.patch`](../pkgs/vendor/orca-ade/bot-group-natural-replay.patch) after all
of these, and drop it before any of them. It is a benchmark the app never loads. After changing a
rule, a bar or the bidding prompt, build it with `nix build '.#orca-ade.naturalReplay'` and compare
`natural-replay report` on labelled posts from before and after. `natural-replay collect` first
makes real, billed bids on those posts. The report holds counts, times and post numbers, never room
text; keep the posts and the collected bids out of the repository.

## `grok-sandbox.patch`

Rebase [`grok-sandbox.patch`](../pkgs/vendor/orca-ade/grok-sandbox.patch) after `tohru-host-opencode2.patch`
and `agent-resume-wrapper.patch`. It adds Grok to the agents a host bot starts with its own command
(`nixBotHostCommand`) and to those whose automatic resumes go through `agentResumeWrapper`.
Everything else about Grok is upstream's: launches, `--resume`, the `/hook/grok` status events and
`~/.grok/hooks/orca-status.json`. Orca sets `GROK_HOME` only for chats, and `agent-sandbox-exec` tells
a chat outside Git by it. If upstream renames that variable, or the hook form's `grokHome` field,
change `spot.blood` and `hook-request.ts` in `pkgs/sandbox/agent-sandbox`. Upstream has no verified
way to ask Grok for a group room decision, so Grok bots don't bid there, like OpenCode's.

## `worker-auto-name.patch`

Rebase [`worker-auto-name.patch`](../pkgs/vendor/orca-ade/worker-auto-name.patch) after
`bot-group-natural-reply-request.patch`. Source Control AI tokenizes `agentCmdOverrides` without
shell expansion, so the sandbox override `~/.orca/nix/bin/orca-sandbox-launch` failed to spawn with
ENOENT, which Orca shows as "Claude isn't installed" under Couldn't auto-name. The patch expands a
leading `~/` in `spawnSupervisedAgent` against the spawn's `HOME`, so branch naming, commit messages
and model listings run through the sandbox launcher. It also titles orchestration workers
(`orchestrationProvenance`) instead of renaming their branch and folder, which coordinators, linked
tasks and landing requests already name: the title is the task's `Link as:` or `item N · status ·`
title, else the naming agent's answer, else the task's first line when that agent fails, and it
never replaces a manual label or a kept name. Try again repairs a worker's failed name the same way,
even on a published branch. If upstream moves `first-work-branch-rename.ts`'s branch read or the
retry's availability check, follow it.

## `assistant-read-ids.patch`

Rebase [`assistant-read-ids.patch`](../pkgs/vendor/orca-ade/assistant-read-ids.patch), the one patch the
`tohru-assistant` app needs, copied from its `integrations/orca/`: `agent read --ids` says who wrote
each entry, which request an answer belongs to and the owner's newest request
(`newestOwnerRequest`), and `agent send --text-file` keeps a message out of the process list. Change
it there first, then copy it here.

## `agent-resume-wrapper.patch`

Rebase [`agent-resume-wrapper.patch`](../pkgs/vendor/orca-ade/agent-resume-wrapper.patch), which runs the
Claude, Codex, Muse, Antigravity and (with `grok-sandbox.patch`) Grok resumes Orca starts when it reopens through `agentResumeWrapper`
as `<wrapper> <agent> <args>`, for local workspaces only. `home` sets it to `agent-sandbox-resume`
(`orca.agentResumeWrapper` in [`agent-sandbox.nix`](../users/jesse/agent-sandbox.nix)), which
resumes in a sandbox the sessions a sandbox started; other hosts leave it unset. Upstream may add
another automatic resume path besides the pane cold restore.

## Bundled plugins and declarative setup

The build stages jondmarien/orca-discord-presence outside the official launch bundles, under
`share/orca-ade/plugins`. It keeps its pinned commit and declared `chron0.discord-presence`
identity. In 1.4.268 local-folder installs preserve declared publishers; Git installs derive the
publisher from the owner, which would change Discord's identity. Keep checking this compatibility on
upgrades. The Home Manager `orca-declarative-setup` service installs the folder through the native
CLI, including the exact returned consent fingerprint for only this pinned plugin and the theme. It
runs at login, on each switch that activates a new Home Manager generation, and when Orca starts.
The `orca-declarative-watch` service watches `~/.config/orca/orca-runtime.json`, which Orca replaces
once its CLI socket listens (`src/main/runtime/rpc/server/runtime-rpc-lifecycle.ts`) and removes
when it quits. It creates a pending file in the user runtime directory. The setup service removes
that file at startup, so another start during setup leaves a pending file for the path unit to pick
up on exit. Follow the runtime file if a release moves it or writes it earlier. With Orca stopped,
or only a crashed Orca's file left, the service does nothing. While Orca runs it retries a failure
five times over about two minutes, then fails until the next Orca start or switch. A repository
added while Orca runs gets its declared base branch then too. It skips an already installed source,
disabled plugins and development overrides. It also uninstalls the plugins in `retiredPlugins`
([`features/desktop.nix`](../users/jesse/features/desktop.nix)) that Nix installed into a profile,
with their data: installs are copies, so dropping a plugin from the package alone would leave it
running. Each plugin has an inert `nix-installation.json` naming its store folder: native same-byte
installs otherwise retain their previous provenance, causing each run to reinstall a changed source
path. Native updates from a local folder keep that pinned source rather than following a catalog.
Builds and activation do not contact Orca or start its UI. Inspect failures with `journalctl --user
-u orca-declarative-setup` and retry with `systemctl --user start orca-declarative-setup` when the
runtime is running. To move the plugin, change `rev`, refresh its hash and review the new source's
fetches, spawns and writes. Existing `discordPresenceSettings` merging, URL/token fallbacks and the
generic "Working in Orca ADE" detail remain unchanged.

## Edits `postPatch` makes

The `postPatch` also edits upstream source in place: it drops the AppImage's glibc floor check and
its downloaded Node runtime, skips the Docker build of the Wayland clipboard helper, which
`buildPhase` compiles instead, builds the provider exec helper and the journal file lock with the
host compiler instead of Docker, drops the glibc floor check on the Rust terminal host, skips
generating the packaged Node compile cache (Electron writes none in the build sandbox, and startup
runs without one), and makes directories it uploads over SSH writable after they're extracted on the
remote. Each uses `--replace-fail`, so a moved line fails the build; find where the new release does
the same thing. Packaging requires the `native/orca-terminal-host` crate (since 1.4.300 at the
latest), which cargo builds from the vendored `cargoDeps`; refresh their hash with the source and
follow `cargoRoot` if upstream moves it. Keep-awake now uses
`globalSettings.keepComputerAwakeWhileAgentsRun` alongside other declarative settings, without a
source default substitution.

## `sandbox-wrapper-deployment.patch`

Structured sandbox Command overrides use `~/.orca/nix/bin/orca-sandbox-launch orca-sandbox <agent>`,
accepted by the native literal parser; automatic resume routing is unchanged. The portable
[`sandbox-launch.sh`](../pkgs/vendor/orca-ade/sandbox-launch.sh) strips the provenance marker, then
preserves Darwin's first executable `sandbox-*` in PATH and Linux's `agent-sandbox-exec` selection,
passing every remaining argument unchanged. Home Manager installs the local executable; the narrowly
scoped [`sandbox-wrapper-deployment.patch`](../pkgs/vendor/orca-ade/sandbox-wrapper-deployment.patch)
includes it in verified template artifacts, preserves its mode, and installs it into the remote
user's same home-relative path before a POSIX orcad launch. This avoids relying on remote login PATH
or Nix store paths. The template adds only that resource and its hash; its release runtime bytes
remain unchanged. Test Darwin/Linux dispatch and a simulated local deployment on upgrades; actual
SSH-host execution still needs an explicit runtime smoke test.

## The Bun runtime

Since 1.4.317 a policy upstream publishes can enroll an install in its Bun runtime: the app
downloads a stock `orca-runtime` into the profile and runs the CLI, terminal daemon and backend
helpers on it, without any of these patches, the host Git guard included. The wrapper sets
upstream's kill switch, `ORCA_DISABLE_BUN_AOT_RUNTIME=1`, and `postPatch` removes the CLI launcher's
branch; check that both still cover every place that runs that binary (`rg
resolveDesktopBunAotRuntimePath src`). As of 1.4.320 that policy (`config/bun-aot-policy/`) enrolls
every Linux install, so these two switches are all that keeps the patches in effect.

## Relay methods

The sandbox relay admits only the RPC methods listed in
[`relay-methods.ts`](../pkgs/sandbox/agent-sandbox/node/src/relay-methods.ts), so a new Orca command is
refused in sandboxes until someone adds it. Since 1.4.321 `orca bot chats close` can close any bot's
idle side chats (`--bot`): the relay refuses it, and its test keeps it so, while host bots can run
it.

## Telemetry

`telemetryOptedIn` forces only `telemetry.optedIn` when a profile loads, since that block also holds
the install ID and cohorts. Nothing is sent either way: telemetry needs the PostHog key and build
identity that only upstream's CI compiles in, and this build and the release's orcad template both
leave them unset; check that `orcad-server.js` still reads `ORCA_POSTHOG_WRITE_KEY` as an unset
global. Crashpad keeps its dumps local.

## Restarting after an update

A switch leaves the running Orca on the old release until it restarts, and only Jesse decides when:
Tohru restarts it with [`orca-restart`](../pkgs/cli/orca-restart) when he asks, never after an update or
from an automation ([orca-restart.md](../users/jesse/claude/rules/orca-restart.md)). It quits Orca
from a transient user unit, leaves the terminal daemon for the new Orca to reattach, relaunches with
`orca-ide open` and wakes the chat agents the restart interrupted in paced batches. The unit has no
Orca sender identity, so `orchestration send` refuses it (`no_active_sender_terminal`); it reports
the outcome to the calling chat with `agent send`, and retries only with `--retry-request`. Orca
refuses that for a bot's session in a group room, so a restart run from one needs `--notify-chat`.
If Orca changes that command's flags, receipt or refusal codes, follow them in `classify` (`src/orca.blood`).

## Checks after an update

After the restart, check in Orca:

- connect a sandbox workspace over SSH and check that orcad deploys and its
  terminals open;
- copy text from a terminal and the editor and paste it into another
  application, which goes through the Wayland clipboard helper;
- check that a `claude` typed into an Orca terminal and one Orca launches
  both show working and done in the sidebar, with the running tool, locally
  and in a sandbox workspace over SSH;
- on `home`, start `sandbox claude` and `sandbox codex` in a local
  workspace and a plain `codex` in another, quit Orca and stop its daemon,
  reopen it and check that both sandboxed sessions resume in new sandbox
  containers, the plain Codex resumes on the host, and an agent in a sandbox
  workspace over SSH resumes with its plain command;
- on `home`, pick OpenCode in the new-worktree agent picker and check that
  it opens plain `opencode` in that repository's sandbox, since
  `agentCmdOverrides.opencode` relies on Orca treating a resolvable override
  as installed;
- open a Claude chat tab (Settings → Experimental) and check that its
  `claude` process has `--settings`;
- check the chat view, sidebars, tabs, popovers and status bar use Mocha, then
  open a file and a diff to check the Catppuccin Monaco theme;
- run `orca-ide agent hooks status --json` and check that Claude reports
  `installed`;
- on the phone app, open the paired computer and check that its pages load
  instead of "This phone needs a newer Orca there";
- check that `~/.claude/settings.json` is unchanged and that a plain
  `claude` outside Orca has no Orca hooks;
- check that Settings → Plugins lists Discord Rich Presence as Bundled and
  enabled without a consent prompt, and that Discord Presence: Show Status
  reports `connected=true` against arRPC with `detail=generic`;
- check that Getting started shows Enable Orca CLI as done. It only looks
  for the `orca-cli`, `orca-computer-use` and `orchestration` skills, which
  [`features/desktop.nix`](../users/jesse/features/desktop.nix) installs
  from the release's `skills/`, so a renamed or added skill leaves it undone;
- check that Settings → Orchestration shows every detected agent covered,
  with no Review skill warning. Orca's bundled-skill plan only counts a real
  `~/.agents/skills/<skill>` folder holding exactly the release's `SKILL.md`
  (Codex and Grok read it directly), with `~/.claude/skills` and
  `~/.gemini/config/skills` (Antigravity) linking to that folder; a link
  into the store reads as another owner's skill. So the activation copies
  each `SKILL.md` there, and the agent sandbox mounts that folder. If Orca
  moves a provider's skill folder (`skill-install-providers.ts`) or changes
  how it classifies a copy (`bundled-skill-classification.ts`,
  `bundled-skill-plan.ts`), follow it.
