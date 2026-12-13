---
name: orca-worktrees
description: Place, launch and close out Orca worktrees and the worker agents in them, choosing parent card, Git base, project and model. Use before creating an Orca worktree or card, launching workers on worktrees, or removing a worktree after its work is merged.
---

# Orca worktrees

## Orca context

- A session is in an Orca context when it has Orca session metadata (`ORCA_WORKTREE_ID`, `ORCA_TERMINAL_HANDLE`, `ORCA_PANE_KEY`, `ORCA_TAB_ID`), Orca's current-context lookup finds it, or I ask for Orca. An installed Orca executable or `ORCA_CLI_COMMAND` alone doesn't establish it.
- In that context, use Orca worktrees through the `orca-cli` skill without a separate request. Outside it, use the Agent tool's worktree isolation or `git worktree add`. An explicit request for a particular tool wins.
- Delegating to separate worktrees means Orca-managed worker agents in them, including requests for "subagents on worktrees" or an "agent team on worktrees", from Claude or Codex, on the host or in the sandbox, over skill defaults that prefer internal subagents. Delegation that needs no separate worktree may still use internal subagents.

## Launching workers

- Use the `orchestration` skill when workers report back, and `orca-cli` for a handoff with nothing expected back. Load the session CLI's version-matched guide and its child-worktree placement reference first, and let Orca create and launch the workspaces.
- Use the coordinating agent's harness unless I name another.
- Child cards: code-writing tasks use Claude `--model 'claude-opus-5-5[1m]' --effort medium` or Codex `--model gpt-6.2-sol --effort medium`. Managerial work that writes no code (landing, merging, pin bumps, status checks, triage, running existing commands, research, lookups) uses Claude `--model claude-sonnet-5-5` or Codex `--model gpt-6-luna`. The coordinator decides per task and states the model in the spec. Apply these to every child, including children of a new top-level card, over inherited or installed defaults and over skill advice to omit `--model`. A model or effort the task names wins.
- A new independent top-level card inherits the spawning session's active model and effort when it uses the same harness, passed explicitly; read the spawning session's selection rather than assuming the global config. Otherwise use that harness's configured defaults.
- Check every worker has an Orca-managed agent session attached to its card, so I can follow it. If Orca can't launch a worker, report it; never substitute an internal subagent silently.

## Placement

- Parallel workers on the current task are child worktrees of the current card ("implement this with 3 subagents on worktrees", "use an agent team on worktrees"). Resolve that parent once and use it for every worker rather than nesting workers under each other: `--parent-worktree active` from the coordinating workspace, or the exact resolved selector elsewhere.
- "Make a new worktree for this feature" or "for this other thing" means an independent top-level card in the same project with `--no-parent`. If that feature needs parallel workers, create its card first and place them under it. Explicit requests for child, independent or stacked work win.
- Orca bots put work unrelated to any project (research, lookups, one-off tasks) in a workspace under their own folder (`~/.orca/bots/<bot>`), never as a card in an unrelated project.
- Keep child and independent worktrees in the current project; creating a worktree never authorizes creating or registering a project. For local same-project creation, omit `--repo` and `--project`. If the context is ambiguous or a remote host needs a target, resolve the existing project and pass its exact selector.
- Card placement and Git ancestry are separate. Independent cards use the project's default base unless I ask for a base or stacked work. Workers on the current feature use the feature's branch as their base when they need its commits. Infer all this without routine confirmation; ask only when the project or parent can't be resolved.

## Closeout

- Once a one-off worktree's work is merged into its parent or `main` and its task is closed, close it out in the same step unless I ask to keep it. This covers every one-off worktree you or your workers made, including independent top-level cards. Long-lived worktrees and main checkouts are never closed this way.
- For an Orca-managed worktree, run `worktree-closeout <worktree>` from outside it, with an Orca selector or its path. It refuses unless the worktree is merged into its parent's branch (or the main checkout's, or `--into <ref>`) and has no tracked changes, copies its `.tmp/` and untracked files into the main checkout's `.tmp/<worktree-name>/` without overwriting, then removes it through `orca worktree rm`. `--dry-run` shows what it would copy. It works the same in a sandbox, on the worktrees that sandbox and its workers made. If it refuses, resolve what it names instead of removing the worktree by hand.
- Otherwise use `git worktree remove`, after checking nothing unmerged or uncommitted would be lost and copying still-useful `.tmp/` reports to the main checkout's `.tmp/`.
- Don't pass Orca's keep-open option unless I ask to keep a session or worktree open.
- Scope cleanup to the worktree requested: "this worktree" is the current task's worktree. Leave unmerged worktrees, ones you didn't create and the parent open unless I ask.
