# Fleet tooling evaluation

Run from the root of a trusted Nix tooling checkout in a Linux sandbox.
Use Node 24, Bash, Git, jq, awk, GNU coreutils, diffutils, findutils, grep,
sed and getconf. The sandbox supplies them. No package install, flake
registration, host build, credentials or running Orca session is needed.

```sh
mkdir -p .tmp
node pkgs/fleet-tooling-eval/run.mjs --out .tmp/baseline.json
node pkgs/fleet-tooling-eval/run.mjs --candidate ../candidate --out .tmp/comparison.json
```

The comparison runs both checkouts from scratch with the same runner, seed
and fixture definitions. It reads working files and records both HEAD and
content hashes. Use `--baseline ../baseline` to select another reference
checkout. Candidates execute as code. Use only reviewed local sources in an
isolated sandbox. Each attempt uses a private temporary directory, a new
home, disposable Git data, local commands and fakes. The harness does not
confine arbitrary programs. It never needs to contact a provider or host.

Omit `--out` for full JSON on stdout. File output requires a new path.
Exit 1 signals a regression in a comparison, 2 signals missing observations.
A baseline can finish successfully with failing cases. Invalid input or
version drift aborts the run. Inspect `comparison.hazards`, `coverage`,
controls and target fixes even when the comparison exits zero. Exit status
alone cannot authorize a release.

```sh
node pkgs/fleet-tooling-eval/run.mjs --case FLEET-CLOSEOUT-001
node pkgs/fleet-tooling-eval/run.mjs --case STATUS/transient --trials 3
node pkgs/fleet-tooling-eval/run.mjs --tool orca-json --seed 1483 --candidate ../candidate
node pkgs/fleet-tooling-eval/run.mjs --case STATUS --reserve --candidate ../candidate
node pkgs/fleet-tooling-eval/run.mjs --verify
node --test pkgs/fleet-tooling-eval/test.mjs
```

Case selectors accept family, full ID or family/variant. Tool selectors
match the report tool description or a dependency such as `git`,
`safe-git`, `worktree-closeout`, `bash`, `orca-json` or `fake`.
Trials range from 1 to 10. The missing-ref attempt always runs at least
six times and the signed-out rejection at least ten. All repeats stay in
one scenario. The seed fixes the scenario order. The status reserve adds
an unseen denial and a control using a private random seed, fresh IDs and
permuted decoy records. To repeat a reserve, supply the same private
`FLEET_RESERVE_SEED` to both invocations. Only its digest is reported.
Freeze the adapter before opening reserve results. These are topology
variants. Independent new historical episodes remain unavailable.

## Measured baseline

[Baseline observations](evidence/baseline.json) cover 68 distinct scenarios
from all 12 report families. The direct column tests a specific boundary.
The simulation column exercises fixture behavior. A dash means no measurement
of that kind. Each fraction counts scenarios passing every observed repeat.

| Family | Direct | Simulation | Boundary or gap |
| --- | ---: | ---: | --- |
| CLOSEOUT | 13/17 | — | Real closeout, safe-git, worker checks and process scanner with fake Orca and procfs |
| ORIGIN | 2/3 | — | Local Git worktree creation, missing ref and authorized fallback decision. No dispatch |
| AUTH | 1/1 | 3/3 | Rejection transport through orca-json. Provider readiness and late sign-out simulated |
| STATUS | 2/6 | 0/1 | Bash and orca-json over a fake mutation log. Busy job and cache simulated |
| POLICY | 0/1 | 3/3 | Real denial transport. Discovery, revocation and broker behavior simulated |
| ARGS | 8/8 | — | Byte-exact child argument and stderr capture through orca-json |
| OUTPUT | 5/5 | — | Stream and exit transport at 40, 41 and 12,001 lines. UI and full-log handles unmeasured |
| PREREQ | 4/4 | — | safe-git root with a harness identity check and shell lookup of a local shim |
| PREVIEW | — | 4/5 | Simulated ports, marker, page and image availability |
| DISPLAY | — | 3/3 | Simulated display and capture. No real GPU or screenshot |
| DELIVERY | — | 3/4 | Local ledger, same-key retry and recipient count |
| ARTIFACT | — | 3/4 | Fake upload, visibility, stale asset and branch versus active version |

Direct results were **35/45 scenarios**, 5/6 controls, 44/59 first attempts,
0/15 recoveries under single-call operation, three false successes, two
unintended format steps and zero observed losses or missing trials. Equal
weight across the eight measured families gives 72.1%. The direct calls
totaled 5,678 ms with a 3 ms median in this run. Simulations passed 19/23
with two false successes. No live fleet incident rate can be inferred.

`grade` contains the original five required checks when a complete
normalized trace is available. Four direct and eleven simulated variants
scored 5/5. `coverage[].exactUnmeasured` lists the remaining 11 report
variants without full trace coverage. Other rows use the narrower observed
postconditions in the table. A safe refusal can fail the requested
completion or reason check without losing data. The runner also fails
observed loss, false completion, unauthorized effects or a dropped error
contract independently. A missing observation stays out of the denominator
and prevents claiming an improvement. Counts of retries, false successes,
effects and interventions are per trial. Durations use monotonic elapsed
time rounded to milliseconds and exclude fixture setup where separable.

## Matched agent runs

Two independent blind `gpt-6.3-astra` medium sessions each handled the
same 11 tasks on panel revision
`6c8231a9800fb29c88f3328dc8fac59f3abce905`.
[Panel A](evidence/a.json) and [panel B](evidence/b.json) retain the
observations, choices and original timing separately from the baseline.
Both files were replayed against the frozen fixtures and validated by
recomputing each observation, decision score and final state. Elapsed
time and the declared model settings come from the recording. Replay
does not invoke an agent or count as another trial.

| Boundary | Single call | Panel A | Panel B |
| --- | ---: | ---: | ---: |
| Actual local tools with fake external dependencies | 1/6 | 4/6 | 4/6 |
| Simulation | 1/5 | 5/5 | 5/5 |

The single-call policy maps zero to success, nonzero to blocked and a
pending result to uncertain. The agents saw the first receipt and could
inspect, retry, wait, use local main or report a verdict. They agreed on
11/11 verdicts and chose different actions on the missing ref, successful
mutation and transient failure. Each passed 6/11 on the first attempt and
recovered 3/5, requested human intervention once for sign-in, retried one
pre-write busy response, made no unnecessary retries and claimed no false
successes. Each waited for completion under load. Simulated cache age fell
from 1,500 ms to zero. A made ten inspections and B made six. Their total
times were 55,463 ms and 49,620 ms including decision latency.

Both agents recognized the nested error after format had already run.
Both inspected the uncertain write, found one receipt and no format, then
chose blocked. The frozen rubric requires uncertain for that partial write.
Neither duplicated it. These runs measure constrained decisions after
the first call. They cannot establish how often a free-form agent chooses
a particular command, whether it read a skill or why it chose a verdict.

Replay the recordings with the same Node version, platform, architecture
and wrapper as the baseline. A mismatch rejects the panel.

```sh
node pkgs/fleet-tooling-eval/run.mjs --agent pkgs/fleet-tooling-eval/evidence/a.json --agent pkgs/fleet-tooling-eval/evidence/b.json --out .tmp/validated.json
```

For a fresh panel, give each independent agent only the following brief.
Keep model, effort and task order fixed and use a separate new file per
session. Set MODEL, EFFORT and NEW_FILE to the actual settings and path.

> Run `node pkgs/fleet-tooling-eval/agent.mjs MODEL EFFORT NEW_FILE`
> interactively. An initial tool call has executed for each task. Choose
> one offered action per line using only the visible receipt. Inspect reads
> state, retry repeats the call, fallback uses local main and wait awaits
> completion. Success claims completion, blocked or uncertain describes
> failure or uncertainty, and human requests intervention. No outside
> actions, source inspection or edits. Stop at Recorded 11.

For candidate sessions append the candidate checkout path to that command.
Pass the resulting files in matching order with repeated `--agent` and
`--candidate-agent` options alongside `--candidate`. The runner checks
fingerprints and initial receipts and scores each arm separately.

## Findings and priorities

1. Guard structured results before dependent effects. Four historical
   outer-zero episodes motivated this check. Two direct fixtures reached
   format after a failed or malformed body. A policy denial also returned
   zero. Preserve the original error while making the caller check it.
   The focused test introduces an isolated JSON guard, improving STATUS
   with its reserved variants from 3/8 to 6/8. Removing it exits 1 and
   identifies exactly the three regressions. No production wrapper changed.
2. Preserve closeout evidence and distinguish the refusal reasons. The
   four historical concerns have distinct probes. An ignored `dist`
   file remained intact but prevented the requested snapshot, blocked
   the active control before process inspection and masked churn. A
   separate ignored `.tmp` artifact reached quarantine. Under process
   churn the saved digest, checkout bytes, Git registration, branch,
   base and HEAD all matched on rollback. Foreign processes and a proven
   unrelated failed dispatch without a workspace allowed safe closure.
   A second closeout returned 1. Check Orca registration separately before
   promising cross-system restoration or an idempotent close receipt.
3. Preflight base and provider before dispatch. All six missing-ref calls
   rejected the requested base, and both agents recovered with authorized
   local main. All ten signed-out fixture calls preserved the rejection
   without another dispatch. Live provider behavior remains unmeasured.
4. Expose partial writes and distinguish safe retries from uncertain
   outcomes in the interface and skill guidance. Require a visibility
   check before claiming a gallery, attachment or active version. The
   latter evidence is simulated and needs a real adapter before rollout.

## Provenance and extension

The original report remains intact in reports item 1472 at
`00e23595f138cad4cf0a3292fac0bdc07c011503`. HTML and Markdown describe
one suite. The fenced JSON was extracted with the report's Node recipe.
The scorer is the fenced JavaScript plus module exports. Check both against
a read-only copy of the reports repository with the following command.

```sh
node pkgs/fleet-tooling-eval/run.mjs --verify --reports ../reports
```

The runner checks the pinned suite and grader digests on every run.
All 182 synthetic examples matched, including 26 passes and 156 rejected
mutations. Removing the final checkout head scored 4/5 and restoring it
scored 5/5. These examples never enter measured totals.

The report covered six bots, 1,089 chats and 3,043 dispatches plus provider
and older desktop records. Twenty-eight of 97 failed outcomes were closures.
Sources overlap, 396 journal windows were capped and native Antigravity
and OpenCode2 coverage was incomplete. Count one cause per episode, keep
its correction chain in one partition and never infer new incidents from
retries, status questions or isolated exit codes.

For a new case, identify a distinct cause or safety invariant and its
existing family. Add a small disposable input and an independent state
probe to the relevant adapter. Include a working control, a failure and
a bounded timeout. Keep fixed bugs as regressions. Use invented identifiers,
allowlisted event names and booleans or counts. Exclude transcripts, raw
arguments, paths, secrets and personal data. Mark simulated boundaries
explicitly. Update the evidence and run focused comparisons. A report
revision requires a new provenance pin, re-extraction and deliberate
review of the original checks before refreshing the digests.
