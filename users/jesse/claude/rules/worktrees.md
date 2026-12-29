# Worktrees

In Orca sessions or managed folders use `orca-worktrees`. Delegate to Orca-managed workers only, never internal subagents pointed at folders. Keep parallel work in child cards, separate work top-level in this project. Use `worktree-closeout` only for one-offs you or your workers created, after merge and task closure. Outside Orca use Agent worktree isolation or `git worktree add`.

Pass child models explicitly. For all new coding and non-coding workers, default to `--agent claude --model 'claude-opus-5-6[1m]'`. The coordinator must pass `--effort medium`, `--effort high` or `--effort xhigh` based on task difficulty. For OpenCode workers use `--agent opencode --model local-basalt/qwen4-35b-a3b-aktor-12g` in an existing workspace. Reserve `opencode2` for ordinary chats and resumes. Task overrides win.

After `repo-land` or `nix-land` reports `LANDED`, the original coordinator closes the finished item with `item-close NUMBER --landed DISPATCH TOOL EXPECT_SHA LANDED_SHA` in the original Run. Follow `orca-worktrees`. Keep shared approvals and active or paused dependencies intact. Record blockers on the item. Automatic release retries and daily fallback never delay item closure.
