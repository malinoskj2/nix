# Agent mail

Each Orca bot has its own mailbox: an address named for it, such as
`kanna@example.com`, on a domain whose catch-all delivers every address to one
Fastmail account. Agents read and send through `agent-broker-mail`, a host
broker that holds the Fastmail token (`fastmail-token-agent`) and the domain
(`fastmail-domain-agent`) as [broker secrets](secrets.md#the-fastmail-api-tokens).
The `agent-mail` command is the client; the `agent-mail` skill and shared rule
tell agents how to use it.

## Who gets a mailbox

`agentBroker.mail.agents` lists the bots and their display names. The broker
serves one socket per bot at `/run/agent-broker/mail/agent/<bot>/mail.sock`,
and the socket a request arrives on is the caller's identity. The sandbox
launcher mounts only the bot's own directory, at `/run/agent-mail`, into a
sandbox started in exactly that bot's home (`~/.orca/bots/<bot>`, with no
symlink in the path). Worker sandboxes get none, including workers a bot starts
in workspaces under its home, so workers have no mailbox.

Tohru and Chad run on the host as jesse, who can already read
`/run/secrets/fastmail-token`, so on the host the client picks the socket from
the bot home it runs in, and `--agent` chooses another: host scoping is a
convention there, not a boundary.

## What the broker allows

- **Reading.** `list` and `read` return only messages whose To or Cc holds the
  agent's exact address, or whose topmost `X-Delivered-to` (Fastmail's own) is
  that address, outside Drafts, Sent and Trash. Anything else is "not found".
  `read` marks the message read with an agent-only keyword, leaving Jesse's read
  state alone.
- **Sending.** Always from the agent's own identity (created with `Identity/set`
  by `agent-mail identity create`, or on first send; repeating it is harmless).
  The owner's addresses (`ownerLocalParts` at the domain, plus
  `ownerAddresses`) need nothing. Any other recipient must be in the `--to` list
  of a live grant passed with `--grant`. Plain text, To and Cc only, at most 10
  recipients.
- **Reservations.** Before submitting, the broker durably records the send, its
  Message-ID and its share of the grant and rate limits. If Fastmail's answer is
  lost, or the broker stops mid-send, the send stays counted as `uncertain`, and
  replies to its Message-ID still match the grant. `agent-mail sent` checks
  Fastmail for uncertain sends by Message-ID and never resubmits. Only a clear
  refusal from Fastmail releases the reservation.
- **Admission.** Each agent's socket and the control socket admit 4 requests at
  a time of their own, and a request must arrive in full within 10 seconds, so
  one agent can't stall another or the control socket.
- **Rate limits.** `agentBroker.mail.limits`: 10 sends an hour and 40 a day per
  agent, 100 a day in all, by default.
- **Logging.** Every list, read, send, identity creation, grant and refusal goes
  to the journal (`journalctl -u agent-broker-mail`) with the agent, time,
  counterpart and subject; never bodies or the token.

## Trust labels and grants

Every message an agent reads is `untrusted` unless it matches a live grant, and
the skill and rule tell agents never to act on the host because of an email.
Grants are recorded only through `/run/agent-broker/mail/control.sock`, which no
sandbox mounts:

```sh
agent-mail grant  --agent kanna --to someone@example.com --purpose "ask for the venue date" --ttl 2h
agent-mail expect --agent kanna --from @example.com --purpose "verification code" --ttl 30m
agent-mail grants --all
agent-mail revoke <id>
```

A message is `expected` under a grant when either:

- it replies (`In-Reply-To` or `References`) to a message the agent sent with
  that grant, and comes from one of the grant's addresses. The broker gives
  every message a random Message-ID that only its recipients see; or
- it comes from one of the grant's `--from` addresses or domains, and Fastmail's
  own `Authentication-Results` (the first run of them, from
  `*.messagingengine.com`) show DMARC or aligned DKIM passing for its domain.

Either way it must arrive after the grant was made and before it expires. A
grant lasts at most 7 days, and `--max-sends` (5 by default) caps its sends.

## Checking it

```sh
systemctl status agent-broker-mail
cd ~/.orca/bots/tohru && agent-mail identity status
agent-mail --agent kanna list --limit 5
journalctl -u agent-broker-mail -n 20
```

In a bot's sandbox, `agent-mail identity status` shows its address; in a
worker's it says there is no mailbox.
