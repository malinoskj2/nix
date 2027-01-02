# Agent Colab broker

Agents on `home`, on the host and in every agent sandbox, run jobs on a rented Google
Colab GPU machine through `agent-broker-colab`, a host broker that holds jesse's Google
login and the only queue, and starts and deletes the machine. Google gives the account
one GPU machine at a time. The `colab-job` command is the client; `colab-job --help` lists
its options.

## Setting it up

`home` sets `agentBroker.colab.enable = true` and `agentBroker.colab.project`, a Google
Cloud project of the same account with the Colab API enabled and no billing account.
Sign in once on the desktop with any `colab` command, such as `colab whoami`.

The login stays in the desktop keyring. Every five minutes the user service
`agent-colab-login` reads it there and writes `/var/lib/agent-colab-login/login.json`,
which only jesse and `agent-broker` can read and no sandbox mounts. A new sign-in
arrives the same way. While the keyring is locked the last copy stays, and after
`colab logout` it goes. To hand over a new login at once:

```sh
systemctl --user start agent-colab-login
```

Sandboxes started before the switch don't have the socket. Restart them.

## Running a job

```sh
colab-job run --gpu L4 --time-limit 20 \
  --code tools/render --setup 'bash setup.sh' --run 'python3 render.py' \
  --file model.safetensors=/path/to/model.safetensors \
  --input .tmp/scene --settings '{"seed":1}' --name 'scene, seed 1'
```

- **On the machine** both commands run in bash in the unpacked `--code` folder, with
  `COLAB_CODE`, `COLAB_FILES` and `COLAB_GPU` set. The run command also has `COLAB_INPUT`, a folder,
  `COLAB_SETTINGS`, the path of a JSON file, and `COLAB_OUT`, an empty folder for its results.
- **Setup** runs once per machine and has 30 minutes. It starts while the `--file` files are still arriving.
  Each appears at `$COLAB_FILES/NAME` in one step, complete and with its hash checked, so
  setup can wait with `until [ -e "$COLAB_FILES/NAME" ]; do sleep 1; done`.
- **Exit codes of the run command.** 0 is success. 99 means that this GPU is too small, so the
  job moves on to the other GPUs in its list. Anything else is a failure. The
  caller sees only the number, so end the log with the reason. What is in
  `COLAB_OUT` comes back in every case, also after a time limit.
- **Results** go to a new folder, by default `<worktree>/.tmp/colab/<id>`: `out/`, `job.log`
  (the last 4 MiB) and `job.json` (GPU, times, units, hashes). It appears in one step when it is complete.
- **If the client stops,** the job goes on. Use `colab-job wait <id>` and `colab-job result <id>`.

## What the broker does

- **One queue, in order.** It is saved in `/var/lib/agent-broker-colab/state.json` before
  anything acts on it. After a restart the broker continues with the same queue and
  machine, and a running job isn't interrupted.
- **Sharing a machine.** Jobs whose `--code` contents, `--setup`, `--run` and `--file` names and
  contents are all equal use the same machine one after another, as long as its GPU is in the
  next job's `--gpu` list. Any difference deletes the machine first and starts a clean one. A job
  that failed or passed its time limit doesn't cost the next one its machine.
- **GPUs.** It tries the job's GPUs in their order and starts over every minute. After 30 minutes
  without one, that job fails. Every job behind it waits too, so look at `colab-job status` before
  you ask for only a G4 or an A100. They are often taken: on 2027-01-01 two G4 jobs got none in 30
  minutes, and on 2027-01-02 an A100 came after 3. When the account is out of compute units, the job fails at once with
  `NO_UNITS`. Nothing ever buys units. While the account has a machine open that isn't the
  broker's, such as one in jesse's browser, the queue waits.
- **Time limits.** The machine stops a job at its limit and kills everything it started, then
  the next job runs. If it doesn't, the broker deletes the machine five minutes later.
  A job whose machine disappears is tried once more.
- **Deleting the machine.** Two minutes after the queue empties, the broker deletes the
  machine and asks Google until it is no longer listed. Until then nothing new
  starts, and `colab-job status` shows `PROBLEM` after the first failed attempt. It only ever
  deletes machines in its own state file, whose names are random UUIDs behind `broker-`.
- **Self-release.** A program on the machine releases it after ten minutes without a sign of
  life from the broker, which sends one every 30 seconds.
- **Connection.** Colab ends machines without an active notebook or connection. From setup until
  the machine is deleted, the broker keeps one connection to the notebook cell that runs that program, and opens it again
  when it drops or the broker restarts. The program says what it is doing on each change and every 30 seconds.
- **Units.** The broker counts the units of each UTC day for whole machines, setup and idle time
  included, at the rate Google reports or else the one in `agentBroker.colab.gpus`. `colab-job status` shows them.
  There is no daily limit unless `unitsPerDay` sets one. Once that is reached, new jobs are refused and
  queued ones wait for the next day. A job that is already running may go past it, by at most its own time limit.
  The balance in `colab-job status` is from when the broker last asked for a machine, so it doesn't
  fall while one runs. Google reported 9.59 units an hour for an A100.
- **Ledger.** `/var/lib/agent-broker-colab/ledger.jsonl` has a line for each job that got a machine
  and for each machine, with times, units and the caller. A job's units cover its own
  time, so the machines' lines add up to more. It is for reading; the day's count uses the saved state.
- **Room.** Results stay 7 days (`resultDays`), or less when they pass 20 GiB together (`maxResultGiB`), oldest first.
  Code, inputs and large files have 10 GiB (`maxFileGiB`), and go 7 days after their last use or earlier when room is needed.

## What protects the login

A sandboxed agent under prompt injection is the assumed attacker.

- **The login** is readable by the broker alone. It sends it only to
  `oauth2.googleapis.com`, whatever the login file says. The access token goes only to
  `colaboratory.googleapis.com` and `colab.research.google.com`. The machine's own proxy token, which
  opens a shell on it, goes only to the machine. No reply contains any of them, and error texts and
  journal lines are redacted.
- **Hosts.** A client can't name a host. The machine's address comes from Google and has to be under
  `machineHosts`. The broker follows no redirects.
- **The client's files** are stored under their SHA-256. A client that names a file the broker already has must
  prove that it has it too, by hashing it with a random value, so a known hash isn't enough to have a gated
  model copied to a machine. The broker never returns stored files, never unpacks an
  archive and never runs job code.
- **The machine** is untrusted once job code has run. It gets only the files of its own code and its current
  job, whatever it asks for. The broker checks the names, number (64), sizes (2 GiB together) and hashes of
  results before it accepts any, and stores them under numbers. The client checks the names again
  and is the one that writes them into the worktree. Colab's requests for account
  credentials, such as the one for mounting Drive, are never answered.
- **Shared by every caller.** Any sandbox can list, fetch and cancel any job, as with the fal broker. The
  caller's folder and sandbox in the ledger are self-reported. Only the process ID isn't.
- **The process** runs as `agent-broker` with the shared broker hardening and Node's `--jitless`. That leaves
  out WebAssembly, which `fetch` and `WebSocket` need, so it has a small WebSocket client of its own on `node:https`.

Job code runs as root on the machine and could stop the program that releases it. The broker still
deletes such a machine at the latest five minutes after the job's limit, but if the host is down at that moment
only Google's own idle limit ends it.

## Checking it

```sh
systemctl status agent-broker-colab
systemctl --user status agent-colab-login.timer
colab-job status
colab-job list
journalctl -u agent-broker-colab -n 20
```

The journal has an `upload` line for every file that reached the machine, with its size, the seconds it took, the
parts sent and skipped, the failed tries and the average seconds the machine took to answer a part. If
`answerSeconds` is small and `retries` is 0, the connection sets the speed. After a restart the broker sends only the
parts the machine doesn't have yet.

When a machine goes, these lines tell why:

- `close` has its age, when the connection last opened (`connected`) and `dropped`, when the machine was last `heard`
  on it, the last thing it `said`, and when it last took the sign of life (`lease`) and `answered` any request.
- `releasing` means that the machine released itself: `lease` after ten minutes without a sign of life, `time` after its own
  time limit. Without that line, and with `MACHINE_LOST` in the `attempt` line, Colab most likely ended it.
- `kernel` lines show each time the connection opened, dropped or was refused, and a `lease` line the first failed sign of life.

The unit's memory mostly holds the file cache of stored files, which the kernel drops at the limit. The broker
itself needs up to about 0.7 GB while it uploads.

`nix build '.#agent-colab.tests.colab'` runs the broker against a fake Google whose machines
run the real program from `pkgs/services/agent-colab/machine.py`.

## First live test

The tests never reach Google. After the switch, on the host and with no other Colab
machine open:

1. `systemctl --user start agent-colab-login.timer agent-colab-login`, since a switch doesn't start a new user timer
   before the next login. Then
   `sudo stat -c '%U %G %a' /var/lib/agent-colab-login /var/lib/agent-colab-login/login.json`. Expect
   `jesse agent-broker 2750` and `jesse agent-broker 640`. Don't print the file.
2. `colab-job status`. Expect no machine and no `NO SIGN-IN`.
3. Start a small job:

   ```sh
   colab-job run --gpu L4 --time-limit 5 --setup 'echo once >> setups' \
     --run 'nvidia-smi; cat setups; cp setups "$COLAB_OUT/"; sleep 60' --out .tmp/colab-1
   ```

   Expect the GPU in `job.log` and exit code 0. If it fails with `isn't in agentBroker.colab.machineHosts`,
   add the host it names there.
4. Within two minutes run it again with `--out .tmp/colab-2`. Once it is in phase `run`,
   `sudo systemctl restart agent-broker-colab`. The job has to finish, `setups` has to hold one line, and
   `colab-job status` has to show the same machine with 2 jobs.
5. Wait three minutes. `colab-job status` has to show no machine and no problem, and
   `colab sessions` no session.
6. `ls -d ~/.local/share/agent-sandbox/colab` has to find nothing: the switch removes the login copy that
   sandboxes used to mount.
7. From a freshly started sandbox: `colab-job status`, and a job with a `--file` of about 1 GB. Submit the
   same job again and expect no `sending` line.
8. Self-release: start a job with `--run 'sleep 1200' --time-limit 20`, then
   `sudo systemctl stop agent-broker-colab`. About eleven minutes later
   `colab sessions` has to be empty. Start the broker again. It tries that job once more on a new
   machine, so cancel it, and check that the machine goes.
9. Compare `sudo tail /var/lib/agent-broker-colab/ledger.jsonl` with the balance in Colab.

`colab --public-api sessions` doesn't work here. It sends no project, and Google refuses it.

For a long machine life, run a job of more than 30 minutes, such as `--run 'sleep 2400' --time-limit 45`. It has to finish on the
machine it started on, and the journal must have no `MACHINE_LOST`.
