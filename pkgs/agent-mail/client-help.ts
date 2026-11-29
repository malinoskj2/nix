export const HELP = {
  main: `usage: agent-mail [-h] [--agent AGENT] [--json]
                  {identity,list,read,send,sent,grants,grant,expect,revoke} ...

Read and send this agent's own mail

positional arguments:
  {identity,list,read,send,sent,grants,grant,expect,revoke}
    identity            this agent's sending identity
    list                list mail addressed to this agent, newest first
    read                read one message (marks it read for this agent only)
    send                send as this agent; to Jesse freely, to anyone else
                        only under a grant
    sent                your sends of the last day, with uncertain ones
                        checked against Fastmail
    grants              list live grants (yours; --all on the host for every
                        agent)
    grant               host only: record Jesse's OK for an agent to mail
                        people and expect replies
    expect              host only: record that an agent expects mail from a
                        sender
    revoke              host only: end a grant

options:
  -h, --help            show this help message and exit
  --agent AGENT         host only: the bot whose mailbox to use (default: from
                        the bot home you're in)
  --json                print the broker's JSON reply
`,
  identity: `usage: agent-mail identity [-h] {status,create}

positional arguments:
  {status,create}

options:
  -h, --help       show this help message and exit
`,
  list: `usage: agent-mail list [-h] [--new] [--limit LIMIT]

options:
  -h, --help     show this help message and exit
  --new          only messages this agent hasn't read
  --limit LIMIT
`,
  read: `usage: agent-mail read [-h] id

positional arguments:
  id

options:
  -h, --help  show this help message and exit
`,
  send: `usage: agent-mail send [-h] --to TO [--cc CC] --subject SUBJECT [--text TEXT |
                       --text-file TEXT_FILE] [--reply-to REPLY_TO]
                       [--grant GRANT]

options:
  -h, --help            show this help message and exit
  --to TO
  --cc CC
  --subject SUBJECT
  --text TEXT
  --text-file TEXT_FILE
  --reply-to REPLY_TO   message id this answers, for threading
  --grant GRANT         grant id Jesse recorded for these recipients
`,
  sent: `usage: agent-mail sent [-h]

options:
  -h, --help  show this help message and exit
`,
  grants: `usage: agent-mail grants [-h] [--all]

options:
  -h, --help  show this help message and exit
  --all
`,
  grant: `usage: agent-mail grant [-h] --agent GRANT_AGENT --purpose PURPOSE [--ttl TTL]
                        --to TO [--from SENDERS] [--max-sends MAX_SENDS]

options:
  -h, --help            show this help message and exit
  --agent GRANT_AGENT
  --purpose PURPOSE
  --ttl TTL             lifetime, such as 30m, 2h or 1d (default 2h, at most
                        7d)
  --to TO               an address the agent may send to
  --from SENDERS        also expect mail from this address or @domain
  --max-sends MAX_SENDS
`,
  expect: `usage: agent-mail expect [-h] --agent GRANT_AGENT --purpose PURPOSE
                         [--ttl TTL] --from SENDERS

options:
  -h, --help           show this help message and exit
  --agent GRANT_AGENT
  --purpose PURPOSE
  --ttl TTL            lifetime, such as 30m, 2h or 1d (default 2h, at most
                       7d)
  --from SENDERS       an address or @domain
`,
  revoke: `usage: agent-mail revoke [-h] id

positional arguments:
  id

options:
  -h, --help  show this help message and exit
`,
};
