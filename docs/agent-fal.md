# Agent fal broker

Agents on `home`, on the host and in every agent sandbox, run [fal.ai](https://fal.ai)
models through `agent-broker-fal`, a host broker that holds the fal key
(`fal-api-key-agent`, a [broker secret](secrets.md)) and calls fal's
[queue API](https://fal.ai/docs/documentation/model-apis/inference/queue). The
`fal` command is the client; the `fal` skill and shared rule tell agents to use
it only when the user asks for fal in that request.

## Setting it up

`home` sets `agentBroker.fal.enable = true`. Add the key, then deploy it:

```sh
secret add fal-api-key-agent --file <file holding only the key>   # or: secret add fal-api-key-agent (prompts)
secret apply
```

Until the key is deployed, the broker stays stopped and `fal` says there is no
broker. Sandboxes started before the switch don't have the socket; restart them.

## Reaching it

The broker listens on `/run/agent-broker/fal/fal.sock`, which `agentBroker.clients`
(jesse) can connect to. The sandbox launcher mounts that directory read-only at
`/run/agent-fal` in every sandbox, workers' and disposable siblings' included, and
sets `AGENT_FAL_SOCKET`. Every caller shares the socket and the caps. The client
sends its working directory, worktree root and host name, which the ledger records
with the connecting process's host pid; that identity is self-reported.

## Recovering large results

If the outputs together exceed 512 MiB, keep the paid request ID. List the
outputs, then fetch each file you need by its number. This example gets
output 2 from a completed request.

```sh
fal result "$id" --manifest
fal result "$id" --output 2
```

`--manifest` saves the full `result.json` without fetching assets. It numbers
distinct URLs from 1 in response order, including URLs outside the allowed
hosts. Each `--output` call reads the result again, applies the same host and
redirect checks, and downloads just that file (up to 2 GiB). Check the saved
result if the provider changes the order. Neither command submits a job.
If a sandbox's `fal --help` lacks these options after a host update, use the
updated host client from the same worktree or start a fresh sandbox.

## What the broker allows

- **Endpoints.** Any fal endpoint id (`owner/model[/task...]`, lowercase). The ids in
  `agentBroker.fal.endpoints` have a known worst-case `price` in USD per unit, optionally a `unitField` (such as `num_images`) and
  its `maxUnits`, and `surcharges` for options that cost extra: each adds `add` when
  one of its `fields` is set (to anything but false, 0, null, "" or []), or only to
  one of its `values`, or per list item with `perItem`. The table lives in
  `hosts/common/optional/agent-fal-endpoints.nix`; take prices from
  `https://fal.ai/models/<id>/llms.txt`. Any other endpoint is priced only by fal's
  [estimate](https://fal.ai/docs/platform-apis/v1/models/pricing/estimate.md) for
  that input. When fal can't price it completely (`not_supported`, a `partial`
  estimate, or no answer), the broker refuses it before submitting, quoting fal's
  unit price from its [pricing API](https://fal.ai/docs/platform-apis/v1/models/pricing.md)
  when there is one, and the endpoint needs a table entry. `node
  pkgs/agent-fal/catalog-diff.ts [category...]` lists the 3D models (or those in the
  categories given) in fal's public catalog without a known price, and the known ids
  fal has deprecated, removed or no longer lists; it needs no key, and exits 1 for
  the latter.
- **Caps.** A request counts `price` plus its surcharges, times its units, or fal's
  estimate for that input (the larger of its list price and total) when it is higher.
  `limits.perRequestUsd` (10), `limits.perDayUsd` (50) and `limits.perDayRequests`
  (60) refuse anything past them. Days are UTC, and every agent shares them.
- **Allowances.** `agentBroker.fal.allowances.<name>` grants one worktree a temporary
  budget past `perDayUsd`, which only the owner sets and removes. Each has its own socket in
  `/run/agent-broker/fal-allowances/<name>/`, outside the shared directory, and the sandbox
  launcher mounts it at `/run/agent-fal` instead of the shared one only in sandboxes started in
  that `worktree` or below it, so the socket a submit arrives on is what proves its scope; host
  processes and disposable siblings keep the shared one. Between `since` and `expires` (UTC, at
  most 30 days apart) a submit through it skips the daily dollar cap and must fit in
  `budgetUsd`, which counts every unrejected submit since `since` made through that socket or
  whose self-reported caller was in the worktree, so it includes earlier and in-flight submits
  and doesn't reset at UTC midnight. The per-request and request-count caps still apply, and its
  spend still counts toward everyone's day, so other callers never get more than before. Outside
  its window the socket refuses every submit, as it does for an allowance the broker doesn't
  know. While the entry is configured, a shared-socket submit whose self-reported caller is in
  the worktree (a sandbox started before the allowance, a disposable sibling or a host process)
  must fit both the daily cap and the remaining budget, and is refused outright once `since` is
  30 days old, when the ledger may have dropped what it spent. `fal models` through it shows what is left. Remove the entry and switch to end
  it; sandboxes started meanwhile keep a dead socket until they restart.
- **Submits.** Before calling fal, the broker durably records the submit and its cost
  in `/var/lib/agent-broker-fal/ledger.json`. A clear 4xx from fal releases the
  cost. No answer, a 5xx, a 408 or a response without a request id leaves it
  `uncertain`: counted, never retried, and an identical input is refused afterwards.
  So is an identical input submitted within the last day, unless the caller passes
  `--resubmit`. A submit the broker was in the middle of when it stopped becomes
  `uncertain` on restart.
- **Following URLs.** Status, result and cancel requests go only to the URLs fal
  returned at submit, and only if they are on `https://queue.fal.run`; only requests
  submitted through the broker can be queried. The key goes only to
  `queue.fal.run`, `rest.fal.ai` (uploads) and `api.fal.ai` (estimates).
- **Outputs.** The broker downloads every HTTPS URL in a result that is on
  `outputHosts` (`fal.media`, `fal.run`, `fal.ai` and their subdomains), without
  the key, following redirects only within those hosts, up to 16 files and 512 MiB
  combined by default. A single numbered output reserves four of the eight
  download slots, keeping total staging space at most 4 GiB. The broker streams
  files to the client. Other URLs are listed but not fetched.
- **Uploads.** The client reads files and the broker uploads them to fal's CDN, whose
  presigned upload URL must be on `uploadHosts`; the key never goes there. Uploads
  are at most 48 MiB each and 64 MiB per request.
- **Transport.** The broker runs Node with `--jitless`, which leaves out WebAssembly,
  so it talks HTTPS through `node:https` rather than `fetch`, whose HTTP parser needs it.
- **Paths.** The client, running as the caller, reads inputs and writes outputs only
  inside the caller's Git worktree (or working directory), by default to
  `.tmp/fal/<request-id>/`, and never overwrites a file. The broker never touches
  callers' files.
- **Logging.** Submits, outcomes, results and refusals go to the journal
  (`journalctl -u agent-broker-fal`), with the caller and cost; never inputs or the key.
  An internal error is logged with its message, causes and stack, and the client gets
  the message, with the key and any `Key ...` header value redacted.

## Checking it

```sh
systemctl status agent-broker-fal
fal models
fal list
journalctl -u agent-broker-fal -n 20
```

A 403 mentioning an exhausted balance means the fal account needs credits.
