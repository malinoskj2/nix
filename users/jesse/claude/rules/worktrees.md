# Worktrees

In Orca sessions or managed folders use `orca-worktrees`. Delegate to Orca-managed workers only, never internal subagents pointed at folders. Keep parallel work in child cards, separate work top-level in this project. Use `worktree-closeout` only for one-offs you or your workers created, after merge and task closure. Outside Orca use Agent worktree isolation or `git worktree add`.

Unless Jesse specifies otherwise, default all new coding and non-coding workers to `--agent codex --model gpt-6.3-astra`. Pass `--effort medium` for routine tasks, `--effort high` for complex tasks and `--effort xhigh` for difficult tasks.

Coordinators run `ai-usage` before each launch, on each work wake and at checkpoints. If any Codex window is at least 85% used, launch workers with `--agent claude --model 'claude-opus-5-6[1m]'` and the same effort rules. Hand off active Astra workers to Opus at safe checkpoints in their existing worktrees only after confirming each worker stopped. Keep independent work moving. After reset, default new work to Astra once all Codex windows are below 85%. Leave running Opus workers in place.

For OpenCode workers use `--agent opencode --model local-basalt/qwen4-35b-a3b-aktor-12g` in an existing workspace. Reserve `opencode2` for ordinary chats and resumes. Task overrides win.

After `repo-land` or `nix-land` reports `LANDED`, the original coordinator closes the finished item with `item-close NUMBER --landed DISPATCH TOOL EXPECT_SHA LANDED_SHA` in the original Run. Follow `orca-worktrees`. Keep shared approvals and active or paused dependencies intact. Record blockers on the item. Automatic release retries and daily fallback never delay item closure.
