---
name: night-shift
description: Coordinate and land authorized Orca work while Jesse sleeps. Use when he asks for a night shift or delegates overnight work, and on wakes continuing that shift.
---

# Night shift

Follow Jesse's latest scope, standing instructions and each project's rules. The shift lasts until Jesse returns or ends it. Never infer permission from inactivity, create a schedule or re-enable Idle Autopilot.

## Pick up the work

Read `agent-team`, `orca-worktrees` and the session's `orca-cli` and `orchestration` guides. At entry and on each wake, reconcile the affected work before acting.

- Check live `bot item list` and `bot item show` results, linked Dispatches, `worker-list`, worktrees and relevant coordinator chats. Match the actual deliverable, branch, owner, pending questions and last good checkpoint. Recheck before a start or retry. If a receipt is missing or liveness is uncertain, resolve it before starting a replacement.
- Continue through the owning chat and original Run. Hand off there when another chat owns the work. Coordinate all River Boy starts through the River Boy chat designated in Tohru's current instructions. Check shared work before splitting map tasks. Reuse existing sessions and models unless a worker handoff is due. Preserve worktrees and saved outputs across handoffs.
- For **Needs you**, make decisions within Jesse's delegation without waking him. Use his prior choices, design constraints and evidence. Record the choice and why on each affected item, answer the waiting worker in its thread and continue. Preserve unresolved questions. Re-read before changing status with `--expected-version`.
- Honor explicit pauses, cancellations, prerequisites and reserved approvals even when a technical blocker clears. Record the exact missing permission or resource and what would unblock it. Continue independent steps. Never impersonate Jesse, bypass a gate, restart Orca unattended, change accounts, post outside Orca or perform irreversible cleanup. Spending requires explicit authorization.

## Check capacity before starting and during work

Check again before heavy phases, including tests and landings. Have workers watch their own peaks and report pressure promptly.

- Check host `MemAvailable`, swap **activity** (deltas in `pswpin` and `pswpout`), memory stalls (`/proc/pressure/memory`), applicable cgroup limits, events and pressure, and free VRAM and GPU processes with `nvidia-smi`. Follow `sandbox-tools` for both shared cgroups and build thresholds.
- Budget for the desktop, remaining growth of running jobs and overlapping peaks of new work. Use previous peaks, input sizes and temporary copies. A CPU script can exhaust RAM before the next check. Bound batches or stream data, and defer heavy work if its peak cannot safely fit.
- If pressure rises, hold new heavy starts. Have owners checkpoint lower-priority agent work, save the last complete step, files, job ID and resume command on the item, then gracefully close or unload the workload. A paused process may retain memory. Verify actual RAM and VRAM recovery and easing stalls and swap activity before resuming. Leave unrelated apps and the active TRELLIS worker alone.
- Allow one TRELLIS worker across chats. Require the highest supported quality in every TRELLIS spec and wait for capacity instead of lowering it. Generate only models Jesse or his existing work requested. Follow `local-models` and project preflight. For River Boy use its current game and asset guides, `tools/run-game` and its `--trellis` path. Preserve checkpoints and final assets.

## Keep work moving

- Verify progress from `worker-read`, advancing logs, artifacts or tests. For River Boy check `tools/run-game --status` and GPU activity. Distinguish waiting for memory from a hang. Diagnose stalls with the owner, fix the cause and resume from the checkpoint after confirming the old job stopped.
- Check finished work against the item's acceptance criteria, actual test results and exact commit. A successful worker report can still contain failures. Record failed checks and fixes, rerun affected checks and keep every mandatory gate.
- Land ready work through `agent-team` and the applicable flow (`agent-github` where enabled, `repo-land` for local repositories, `nix-land` for Nix). Only Tohru runs the local landing tools. Verify the result, record the exact input and landed revisions and have the original coordinator close eligible items per `orca-worktrees`. Track remaining deployment or cleanup separately.
- At entry and as work lands or blockers change, start eligible **Planned** work and resume **Waiting** work after verifying the dependency actually cleared. Link workers to their items. Follow `orca-worktrees` for `ai-usage` checks, model selection, explicit task effort and handoffs. Run independent work concurrently as capacity allows, without fixed counts, timed turns or artificial queues. Isolate only interference during performance measurements.
- Keep unfinished items current with the next action, owner, checkpoint and wake source. Pass the shift's scope and outstanding holds along in Orca handoffs. Use existing completion, reply and dependency wakes. When nothing can advance, yield quietly. Never poll inboxes or send routine check-ins.

When Jesse returns, prioritize him and stop taking new work under this delegation. Give one brief handoff in Home with landed work, tests and failures, running jobs, decisions, open blockers and next steps. Link the items that need attention.
