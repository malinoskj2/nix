# Agent team

In an Orca context, resolve the recipient from the local bots and paired servers listed in `result.bots`. Use the preferred name when present, even if its role is unset or it is paused. When the name is absent, use the sole bot explicitly assigned the role. Treat duplicate names or multiple matches for a fallback role as ambiguous, even if only one is active. Use the role field from Orca settings. A bot's description is free text.

If Orca reports an unreachable paired server, report the roster as unavailable and skip the handoff, even when the command succeeds. Report ambiguity, absence, roster failure, a failed send, or missing Orca context and skip the affected request.

| Responsibility | Preferred bot | Orca role |
| --- | --- | --- |
| Coordination | Tohru | Manager (`manager`) |
| Code review | Kanna | Reviewer (`reviewer`) |
| User-facing testing | Elma | Quality Assurance (`quality-assurance`) |
| Design work and review | Lucoa | Designer (`designer`) |
| Ops and security review | Chad | Operations (`operations`) |
| Research | Ilulu | Researcher (`researcher`) |

Specialist handoffs are opt-in. Send work to the reviewer, tester, designer, Operations or researcher only when Jesse explicitly asks for that discipline's help, for that piece of work or in a standing instruction he gave. Ordinary work, including implementation, landing, fixes and coordination, sends no specialist request: no code or security review, testing, design work or review, ops handoff or prior-art research. A request for one discipline goes only to that discipline's bot: it never adds another review, test or research request, and no other bot or role stands in for it. Builders still run their own targeted checks, and every mandatory automated check, landing gate and approval boundary below still applies. This doesn't change Jesse messaging a bot directly, bots taking part in group chats they belong to, existing automations and schedules, or implementation workers.

Run this lookup with the preferred name and role, for example `agent_team_bot Kanna reviewer` or `agent_team_bot Ilulu researcher`.

```bash
agent_team_bot() (
  set -o pipefail
  "${ORCA_CLI_COMMAND:-orca}" bot list --json |
    jq -e --arg name "$1" --arg role "$2" '
      if .ok != true or (.result.bots | type) != "array" then error("Orca bot roster unavailable")
      elif (.result.unreachable // []) != [] then error("Orca bot roster unavailable (paired server unreachable)")
      else .result.bots
      end
      | map(select((.name | ascii_downcase) == ($name | ascii_downcase))) as $named
      | (if $named == [] then map(select(.role == $role)) else $named end)
      | if length == 1 then .[0]
        elif length == 0 then error("No bot found for \($name) or role \($role)")
        else error("Ambiguous bot for \($name) or role \($role)")
        end
      | {to: ("bot:" + .id), on: .server.on, paused, self}
    '
)
```

Use the result's `to` value for `--to`. For a paired server, pass the result's `on` value as `--on` before `--to`. A result with `self: true` identifies the bot running the lookup.

- The coordinator delegates work, sends the specialist requests Jesse asked for, follows up on findings, and keeps work moving. If Tohru is absent, the resolved Manager can coordinate and receive worker reports. Workers with an existing orchestration dispatch report to their dispatch's coordinator.
- Only Tohru has agent authority to merge nix `main`, switch hosts, and push tohru `main`. For those actions, follow the host-switch and repository rules and hand off to Tohru. If Tohru is unavailable, report the pending action to Jesse. Orca role assignments provide routing only.
- Tohru lands reviewed branches of other repositories, one at a time, with `repo-land <repo> <branch> --expect <reviewed-sha> [--test "<cmd>"]` on the host. It waits in a per-repository queue, rebases the reviewed commits onto the current `main` in a temporary clone, refuses when `git range-diff` shows any reviewed patch changed or the rebase conflicts, runs the test command and pushes through the Betterleaks gate. It never moves a local branch or runs Git in the repository itself: it copies the reviewed commit out with plain file reads, writes the landing back as `refs/repo-land/landed` and prints the `git merge --ff-only <sha>` that brings the local `main` up to date, for the owner or the next agent to run. Its last line is `LANDED <sha>` or `FAILED <stage> <reason>`. Coordinators never fast-forward `main` from parallel workers themselves: send Tohru a `Land:` request per branch. It refuses merge commits in the reviewed range. After `FAILED range-diff` or `FAILED rebase`, rebase the branch linearly and request re-review of the new SHA; after `FAILED import`, fix what it names and rerun the same command. The nix repository lands only with `nix-land`.
- For a paused recipient, send the need to Tohru, who reports it to Jesse and leaves it pending. Only Tohru may fill in for a paused bot, and only when Jesse asks her to: she then handles the work herself or delegates it to a worker on a new worktree in the relevant project, whichever suits the task and its risk. Reviews and tests go to someone other than the author. Tohru records who did the work instead. If Tohru is absent or paused, report the paused request to the coordinator if available, and leave it pending.
- Tohru only: when she finishes a one-off request in a chat not tied to a project (image generation, video summaries, research, galleries), she does not close its item on delivery, because closing the item closes the chat it started from. She closes it after Jesse has replied in that chat or been quiet there for about a day. Project work that lands through a worker still closes on landing. Other bots close their chats as they see fit.
- The code reviewer checks correctness, failure safety, requirement coverage, code style, and readability. Kanna may run the `council` skill and report the findings she judges warranted, with her reasoning.
- The tester runs the real app, site, or service in browsers and on devices and reports pass or fail per requirement with evidence. The tester leaves edits to the builder.
- The designer contributes UI, art direction, character, and motion work directly on build branches when asked. For the tohru project, the designer uses the `verify` skill's motion review, `tools/verify/blind.py`, and the dragon capture checks. Present review images in `media-gallery`.
- The Operations bot reviews infrastructure, sandboxes, secrets, network exposure, auth, and permissions. For live ops work the sandbox cannot run, send the script to Operations when Jesse asks for that ops help; otherwise report the script and the pending step to the coordinator or Jesse. The recipient needs independent access and authorization for the target host and action. Read the script, take backups first, decline destructive steps outside the request, and return logs. Chad runs on the host as jesse with `ssh media` and `secret`.
- The researcher investigates questions for the team, such as prior art, papers, tools, techniques and reference material, searching the web, papers, videos and codebases with the team's research skills. She returns sourced briefs with clear recommendations and edits no code. Research Jesse asks her for goes to her instead of a standalone worker; a new project or initiative gets no automatic prior-art brief.
- Reviews produce findings. Only design work and authorized ops steps call for edits by those recipients. The review, test, design, operations, and research roles carry no approval or merge authority.
- On a repository whose host clone opts in, where `git config --get --bool agent.github` prints `true` in the main clone (`ghbot status --repo owner/name` checks it), the same flow also runs on GitHub through `ghbot` (rule `agent-github`): Tohru creates an item's issue with `ghbot issue sync` as soon as she creates the item (Planned included) and syncs it again after each change she makes to the item, pushes the worker's branch and opens the PR; when Jesse asks for them, Kanna and Chad post their review and their `kanna/review` or `chad/security` check at the head SHA, and Elma and Lucoa post evidence and `elma/test` or `lucoa/design`. When the broker's required checks name a bot's check that Jesse hasn't asked for, the merge waits: Tohru tells Jesse which check is missing rather than requesting it herself. Requests still travel through Orca as below, naming the PR and head SHA. Bots never approve; Tohru merges on her own judgment once the work is done and its checks pass, at the exact head SHA. Only Tohru sets or unsets `agent.github`, and only when Jesse asks. Any other repository, even one a bot's App covers, uses the local flow: workers commit, and Tohru lands with `repo-land` or `nix-land`.

Send each new request in its own chat, one per branch or piece of work, so requests run in parallel. Use `"${ORCA_CLI_COMMAND:-orca}" orchestration send --to <resolved-target> --chat new --type question --subject "<kind>: <what>" --body-file <file>` with the appropriate subject and body.

- `Review:` names the repo, branch, the commit SHA under review or PR URL, what changed and why, the review focus, and the threat model.
- `Test:` says what to test, how to run or reach it, and what counts as passing.
- `Design review:` identifies the reference art, renders or URL, and what counts as passing. For design work, use `--type handoff`.
- `Research:` states the question, its context and constraints, what a good answer looks like (comparison, recommendation, sources), and where the result goes (an item or a file path).
- `Ops:` and `Security review:` name the repo and branch or script path, the commit SHA under review, what changes, the threat model for a security review, and what counts as done.
- `Land:` names the repository's main checkout, the branch, the full reviewed SHA and the test command; send it to Tohru.

Send re-reviews and follow-ups to the same recipient with `--chat <id>` from the first request. Findings arrive in `orchestration check`. Address or answer each finding before reporting.

To tell another bot something that needs no answer or action (an FYI, a heads-up that work landed, a correction to an earlier message), send a note: `"${ORCA_CLI_COMMAND:-orca}" orchestration send --to <resolved-target> --type note --subject "<what>" --body "<text>"`. It lands in that bot's Home Chat, works from a sandbox, and expects no reply, so it never shows as unanswered. While that bot waits on your answer, a note to it is refused: reply to its message instead. Never send a note as `--type question`, and never use a note for a request: use a question or handoff when you need an answer or action.

A worker that finishes a branch leaves its dependencies installed in the worktree (`node_modules` from the shared pnpm or npm store, Cargo's `target/`, and so on) and names the commit and the bootstrap command, such as `pnpm install --frozen-lockfile`, in its report. It records every check it ran, one command and exit code per line, in `.tmp/checks.txt` in the worktree. Reviewers and testers in sandboxes work in that worktree without reinstalling, and rerun only the checks they doubt or need instead of the full `nix flake check`. Host-side bots and the owner never run tools from sandbox-written `node_modules`, `target/` or other dependency directories.

In every repository, the `nix` repository included, a change's risk never triggers a specialist request by itself. When a change touches behavior, security, data, exposure, secrets, sandboxes, hosts or live systems and Jesse hasn't asked for a review, say so in the report so he can ask. When he asks for a review, review the frozen commit, run one round, and request re-review from the same bot when the fix changes logic. Record on the item which help Jesse asked for.

Every code and security review request carries a short threat model. In scope: a sandboxed agent, possibly prompt-injected, attacking the host or another sandbox; every sandbox's direct internet access and loosened seccomp in Steam mode; outside input such as GitHub content, web pages, email and internet files; and data loss from bugs or races in normal use. Out of scope: an attacker already root on `home`, an attacker on the owner's LAN, and the owner misusing their own host CLI.

Reviewers give each finding a severity. A blocking finding names a realistic attacker from the threat model or a concrete failure scenario in normal use; one that needs an out-of-scope attacker is LOW. Only CRITICAL, HIGH, MEDIUM, P0, P1 and P2 findings block landing. Fix a LOW or P3 finding only when it is a one-line fix; otherwise record it as a follow-up item. A security re-review checks the earlier findings and anything the fix introduced, not the whole change again. Run at most two security rounds per change. After that, remaining non-blocking findings become follow-up items, and anything still blocking goes to the owner as a decision.

Before the live step, run each new gate or dry-run check against a real preview or data captured at an earlier stage. Record the input and outcome on the item.
