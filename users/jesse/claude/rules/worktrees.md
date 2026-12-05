# Worktrees

- In an Orca context (Orca session variables such as `ORCA_WORKTREE_ID` or `ORCA_TERMINAL_HANDLE`, or an Orca-managed folder), worktrees are Orca worktrees and delegating to worktrees means Orca-managed worker agents, never internal subagents pointed at folders. Outside Orca, use the Agent tool's worktree isolation or `git worktree add`.
- Child workers that write code: Claude `--model 'claude-opus-5-5[1m]' --effort medium`; Codex `--model gpt-6.2-sol --effort medium`. Non-coding work (landing, triage, research, status): Claude `--model claude-sonnet-5-5`, Codex `--model gpt-6-luna`. Pass the model explicitly; a model the task names wins.
- Parallel workers on the current task go in child worktrees of the current card; a new feature or other separate work gets an independent top-level card (`--no-parent`).
- Keep new worktrees in the current project. Close out each one-off worktree once its work is merged and its task closed, with `worktree-closeout`, and only the worktrees you or your workers made.
- The `orca-worktrees` skill covers placement, bases, worker launch and closeout.
