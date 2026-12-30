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
- Follow the shared Worktrees rule across harnesses. Unless Jesse overrides it, check `ai-usage` before launches, on work wakes and at checkpoints. Use `--agent codex --model gpt-6.3-astra` by default and `--agent claude --model 'claude-opus-5-6[1m]'` when any Codex window shows 85% used or more. If Codex usage is unavailable, report it and retain the last known routing decision. Never infer a reset from missing data.
- For OpenCode workers, create the workspace first and use `--agent opencode --model local-basalt/qwen4-35b-a3b-aktor-12g` there unless I name another provider/model. The `opencode2` chat alias can lose a worker's model on older Orca releases. Check the effective session model and the provider on the first assistant message when available. A missing or different selection is a blocker. Never retry without a model.
- In a dispatched worker, ask through `orchestration ask` and end the turn. A cancelled local question or failed delivery grants no permission. Escalate delivery failures to the coordinator.
- Pass the agent, model and task effort explicitly for each worker, including workers on independent top-level cards. State the model in the spec. Choose `--effort medium` for routine tasks, `--effort high` for complex tasks and `--effort xhigh` for difficult tasks.
- For other harnesses a task names, inherit the active model and effort when the harness matches, otherwise use its configured defaults.
- Check every worker has an Orca-managed agent session attached to its card, so I can follow it. If Orca can't launch a worker, report it; never substitute an internal subagent silently.

## Handing active Astra work to Opus

1. Ask each affected worker to finish its current safe step, save progress and record the branch, changes, checks, running jobs, remaining work and outstanding approvals. Keep explicit worker choices, pauses and approval boundaries intact.
2. Follow the session's `orchestration` recovery guide. Confirm the worker for that exact Dispatch has stopped before starting a replacement. A stop request, silence or abandonment alone cannot confirm exit. If the stop is uncertain, report that handoff as blocked and continue unrelated work.
3. Continue unfinished work in the original Run and Task on the same existing worktree. Pass the checkpoint, Opus model and task effort explicitly. Verify the new session before continuing.

## Placement

- Parallel workers on the current task are child worktrees of the current card ("implement this with 3 subagents on worktrees", "use an agent team on worktrees"). Resolve that parent once and use it for every worker rather than nesting workers under each other: `--parent-worktree active` from the coordinating workspace, or the exact resolved selector elsewhere.
- "Make a new worktree for this feature" or "for this other thing" means an independent top-level card in the same project with `--no-parent`. If that feature needs parallel workers, create its card first and place them under it. Explicit requests for child, independent or stacked work win.
- Orca bots put work unrelated to any project (research, lookups, one-off tasks) in a workspace under their own folder (`~/.orca/bots/<bot>`), never as a card in an unrelated project.
- Keep child and independent worktrees in the current project; creating a worktree never authorizes creating or registering a project. For local same-project creation, omit `--repo` and `--project`. If the context is ambiguous or a remote host needs a target, resolve the existing project and pass its exact selector.
- Card placement and Git ancestry are separate. Independent cards use the project's default base unless I ask for a base or stacked work. Workers on the current feature use the feature's branch as their base when they need its commits. Infer all this without routine confirmation; ask only when the project or parent can't be resolved.

## Closeout

Unreadable Zword servers can hold a checkout on the host or in a container. Let Zword exit after 15 idle seconds with no calls, jobs or attached clients. Older launchers may need the owning session to end normally. Retry the preview from the original Run after the servers exit. A parent's working directory or a PID namespace never clears a blocker.

- The original coordinator owns cleanup of one-offs created by that Run. Work from outside the target. Leave main checkouts, long-lived cards, parent cards, keep-open requests and worktrees needed by active or paused work alone. Wait for any shared approvals and finish every dependency first. Workers leave dependencies installed.
- After a successful live `repo-land` or `nix-land`, use the exact full SHA passed to `--expect` and the full SHA from the final `LANDED` line. For a completed bot item run `item-close NUMBER --landed DISPATCH repo-land EXPECT_SHA LANDED_SHA` in the original coordinator chat, substituting `nix-land` for Nix. Name the completed linked Dispatch for just that checkout. Repeat per eligible landing. Never infer success from `CHECKED`, a push, a branch tip, or a failed switch. Keep the local branch.
- The command marks the item done first, runs `worktree-closeout` and schedules bounded retries in the same Run only for automatic release. Add `--dry-run` before the number to preview an already closed item. Record blockers and the printed receipt on the item without reopening it. Missing original task or Run, uncertain inventory, a failed retry or a read-only archive destination leaves cleanup pending. Leave daily cleanup in place. Never force release, discard ignored files, override process checks or remove a refused checkout by hand.
- For other one-offs, after the task is closed and the work merged, preview `worktree-closeout --dry-run <worktree>` then run it without `--dry-run`. It verifies ancestry against the parent or main checkout by default. Use `--into <full-sha>` for the verified destination. The command uses `rsync -a --partial` without checksums to copy evidence and untracked files to the main checkout's `.tmp/<worktree-name>/`, omits verified build files, moves the checkout into quarantine, verifies copies byte for byte and removes it with Git. A pin blocks removal. Preserve published gallery links and references before closing.
- Outside Orca, verify no unmerged or uncommitted work would be lost and preserve useful files before using `git worktree remove`.
- Don't pass Orca's keep-open option unless I ask to keep a session or worktree open.
