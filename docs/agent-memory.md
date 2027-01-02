# Agent memory

`agent-memory` keeps the PC usable while many agents work at once. Heavy jobs such as games,
test runs, Nix builds and training start without guessing how much memory they will need. One
small service watches memory, and when it really runs out across the whole PC it closes one job
and lets fewer run for a while. While memory is free, any number of jobs may run.

It never closes an agent, Orca or anything outside the agents' sandboxes.

## Turning closing on

The service starts in watch-only mode: it records which job it would have closed and closes
nothing. Let it run that way for a day, then compare `agent-memory events --since 24h` with what
happened. To turn closing on, set this in `users/jesse/profiles/home.nix` and switch:

```nix
services.agent-memory.close = true;
```

| Option | Default | Meaning |
| --- | --- | --- |
| `services.agent-memory.close` | `false` | Close jobs instead of only recording them |
| `services.agent-memory.jobs` | `16` | After memory ran out, the number of jobs rises again step by step. From this number on it stops counting |
| `services.agent-memory.automation` | `""` | Orca automation to start after a job was closed and when there is room again |

## Commands

They work on the host and in every sandbox that started after the service first ran. `limit` and
`protect` only work on the host.

| Command | What it does |
| --- | --- |
| `agent-memory status` | Free memory, how many jobs may run, each heavy job with its worker and size, and what the service itself has used |
| `agent-memory events --since 2h` | What was closed, when and why, and when there was room again |
| `agent-memory limit [JOBS]` | On the host, show or set how many heavy jobs may run. A number set by hand counts like one after memory ran out: it rises again while memory is free |
| `agent-memory ready KIND` | Ask whether a job may start: exit 0 says start, 3 says wait. `--timeout` waits for a yes |
| `agent-memory keep -- COMMAND` | Run a command that is costly to lose, so it is closed after the other jobs of its sandbox |
| `agent-memory protect [WORKER or JOB]` | On the host, show what is protected, or have a worker's job closed after every other sandbox's. `--off` ends it |
| `agent-memory replay FILE` | Run recorded memory readings through the same rules |

All but `keep` print JSON with `--json`. When the service isn't running they say so and exit
with 1, so a script can fall back to its own check.

## What counts as a job

A job is one session of processes in a worker's sandbox that holds at least 2 GB of memory and
swap. Each command an agent starts has its own session, so closing one leaves the agent and its
other commands alone. The agent's own session is never a job. A session that another agent runs
in is listed but never closed.

A process can call itself anything, so its name alone doesn't make it an agent. The service looks up
which file it runs and finds the same file in the host's Nix store. A `claude` that is really
Python counts as an ordinary job, and so does the `claude` program when Claude's shell uses it as
`grep` or `find`. When the file can't be told, or is an interpreter that may run an agent's
script, the session is spared as well and listed with "it may be an agent".

The `agent-job` supervisor of a detached job is left alone, so that it can record how the job ended,
and its memory doesn't count. One that isn't the real program, or that holds 256 MB or more, is part
of the job like any other process.

A Nix build runs in the host's build daemon, outside the sandbox. It counts for the command that
waits for it, and closing that command ends the build. Builds started outside the sandboxes, such
as a landing, are listed but never closed.

## Protecting a job

Some work, such as a local TRELLIS run, should go after everyone else's. A sandbox can't ask for that
itself, since it could pass anything off as such a run. On the host, name its worker as `status` does:

```sh
agent-memory protect river-boy/reef
```

It covers one job at a time: the oldest in that sandbox started with `keep`, now or later.
`tools/run-game --trellis` in River Boy starts its job that way. The protection lasts until the
sandbox ends or `agent-memory protect river-boy/reef --off`, so one command covers several runs in a
row. For a job started without `keep`, give its number from `status` instead. That ends with the job.

- At most two can be protected at once.
- The protected job is closed only when no other sandbox has a job that may be closed.
- `status` marks it, and the events show when a protection began and ended and which job went in its
  place.
- When two sandboxes have the same name, the command refuses it, because one may be posing as the
  other. `agent-memory status --json` shows each job's `group`, which has the container's number.

## When it acts

| State | Condition | What happens |
| --- | --- | --- |
| Fine | At least 8 GB free | Jobs start, whatever their number. If memory ran out before, one more may run after every 10 minutes with at least 16 GB free, and any number once 16 may |
| Tight | Less than 8 GB free | `ready` says wait. Nothing is closed |
| Out | Less than 3 GB free, and programs waited for memory at least 5% of the time, for about a second | One job is closed, and from then on one fewer may run than did |

Free memory means the least of what the PC has left and what the memory caps of `agent.slice` and
`agent-sandbox.slice` leave. The build daemon has a cap of its own. When that one runs out, only a
build is closed.

The service takes the job from the sandbox that holds the most memory. The kernel counts that, with
everything in the sandbox and the builds it waits for. Within the sandbox an oversized job (16 GB
or more) goes first, the largest of them if there are several, and otherwise the newest job. Jobs
started with `keep` go after the sandbox's others.

If that sandbox has no job that may be closed, the next one is only considered when the first holds
less than 8 GB and no spared session of 2 GB or more. Otherwise nothing is closed, and the event
`nothing-to-close` names the sandbox. So a sandbox that passes a job off as an agent, or hides its
memory in some other way, can't make the others pay for it. If memory then really runs out, Linux
kills a process itself.

A sandbox with a protected job is passed over without these limits: the smaller sandboxes' jobs go
first, and then its own. Its other jobs aren't protected, and go when it holds the most.

The service sends the normal stop signal, and after 3 seconds it stops what is left by force. It
then waits 4 seconds for the memory to come back before it looks for another. When a job's processes
are gone but its sandbox still holds more than half of the memory 2 seconds later, the job counts as
not closed. If a job that started since then is picked next in that sandbox, it is stopped by force
at once.

`ready` also says wait for 30 seconds after another job of the same kind started, since jobs grow
fastest while they load. Starts are counted for each sandbox. However often one asks, it holds the
others back for only one start every 2 minutes.

In watch-only mode `ready` asks for 16 GB instead of 8, because nothing would be closed if the job
grew too large. A job that would have been closed counts as gone until it ends.

## What it costs

Linux wakes the service when programs have waited for memory for 50 ms within 2 seconds. Without
that it sleeps. It looks every second only while memory is tight, and every 30 seconds while the
number of jobs counts. `agent-memory status` shows its processor time, its memory and
how often it woke. Its code stays locked in memory, so it can still act when the PC is full.

## What a sandbox can see and do

The service has two sockets. The host's tells everything, sets the number of jobs and protects a
job. The one for sandboxes is in a folder of its own, and the launcher mounts only that folder,
read-only. Through it a sandbox can use `ready`, `status` and `events`. For each job it learns the
kind, the size, the age, the worker's name and whether it is costly to lose or protected. The command
line, the folder and the Orca session and terminal stay on the host, in past events too. Control
characters are taken out of every name and command that a sandbox chose.

The service never waits for a caller. One that says nothing is dropped after 2 seconds, and with 64
of them on a socket the oldest makes room.

## Waking a bot

With `services.agent-memory.automation` set and closing on, the service starts that Orca
automation after it closed a job, when it could not close one, and when there is room again for the
first time. The automation needs no schedule. Its prompt can read `agent-memory events --since 1h`
and `agent-memory status`. If Orca doesn't answer, the service tries again at its next event, three
times at most for each event. Closing a job never waits for Orca.

To check the automation's name, run `agent-memory wake NAME`.

## Files and logs

- `~/.local/state/agent-memory/events.jsonl` holds the events. At 2 MB it keeps the newest 1,000.
- `~/.local/state/agent-memory/state.json` holds the number of jobs while it counts, what is
  protected and the events Orca hasn't heard of.
- `journalctl --user -u agent-memory` shows the same events as they happen.
- `$XDG_RUNTIME_DIR/agent-memory/agent-memory.sock` is the host's socket, and
  `sandbox/agent-memory.sock` beside it is the one sandboxes see under `/run/agent-memory`.

## Tests

`nix build '.#agent-memory.tests.unit'` runs the rules on made-up job lists. `nix build
'.#checks.x86_64-linux.agent-memory-vm'` boots a virtual machine with the same slices, build daemon
and service, fills its memory with fake jobs, some of them posing as an agent or a supervisor, and checks
which ones are closed, how long that takes with a crowd on both sockets, and what a sandbox can see.
It needs about 12 GB of free memory.
