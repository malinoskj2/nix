# Worktrees

In Orca sessions or managed folders use `orca-worktrees`. Delegate to Orca-managed workers only, never internal subagents pointed at folders. Keep parallel work in child cards, separate work top-level in this project. Use `worktree-closeout` only for one-offs you or your workers created, after merge and task closure. Outside Orca use Agent worktree isolation or `git worktree add`.

Pass child models explicitly. Default Codex to `gpt-6.3-astra` with medium, high or xhigh effort by difficulty. Task overrides win.
