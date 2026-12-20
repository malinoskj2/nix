import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, readlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import {
  DEFAULT_MESSAGE,
  type Deps,
  type RunOptions,
  type RunRecord,
  type RunResult,
  errorCode,
  isRunRecord,
  main,
  parseArgs,
  selectAgents,
  spawnRun,
  stateDir,
} from './orca-restart.ts'

const here = dirname(fileURLToPath(import.meta.url))
const HOME = '/home/jesse'
const ORCA_IDE = '/etc/profiles/per-user/jesse/bin/orca-ide'
const ORCA_EXE = '/nix/store/abc-orca-ade-1.4.311/libexec/orca-ade/.orca-ide-wrapped'
const SELF = 'aaaaaaaa-0000-0000-0000-000000000000'
const GROUP_MEMBER = 'bbbbbbbb-0000-0000-0000-000000000000'
// Captured from a detached restart's log (Tohru's specs/restart-batch.log).
const NO_SENDER =
  "no_active_sender_terminal: Could not determine the calling terminal for this orchestration command. Pass --from with your own terminal's handle — another pane's handle would act on its mailbox — or run the command inside a live Orca terminal with ORCA_TERMINAL_HANDLE set."
const REQUEST_ID = /^\d{13}-[0-9a-f]{32}$/

interface Call { cmd: string; args: readonly string[]; env?: Record<string, string> }

interface AgentSpec {
  id: string
  state?: string
  terminal?: boolean
  bot?: string | null
  hostId?: string
  archived?: boolean
}

function ps(agents: AgentSpec[]): string {
  return JSON.stringify({
    ok: true,
    result: {
      totalCount: agents.length,
      truncated: false,
      worktrees: agents.map((a) => ({
        worktreeId: `repo::/w/${a.id}`,
        path: `/w/${a.id}`,
        hostId: a.hostId ?? 'local',
        isArchived: a.archived ?? false,
        bot: a.bot ?? null,
        agents: [
          {
            paneKey: a.terminal === true ? `${a.id}:pane` : `structured-agent-session-${a.id}:tab`,
            address: a.terminal === true ? null : `orca_session_id:${a.id}`,
            orcaSessionId: a.id,
            state: a.state ?? 'working',
            agentType: 'claude',
            displayName: `task ${a.id}`,
          },
        ],
      })),
    },
  })
}

function statusJson(running: boolean, pid = 4242): string {
  return JSON.stringify({ ok: true, result: { app: { running, pid: running ? pid : null }, runtime: { appVersion: '1.4.311' } } })
}

const ok = (stdout = ''): RunResult => ({ status: 0, stdout, stderr: '' })
const fail = (code: string, message: string, data?: Record<string, string>): RunResult => ({
  status: 1,
  stdout: JSON.stringify({ ok: false, error: { code, message, ...(data === undefined ? {} : { data }) } }),
  stderr: `error: ${code}: ${message}\n`,
})

function flag(args: readonly string[], name: string): string {
  const index = args.indexOf(name)
  return index === -1 ? '' : (args[index + 1] ?? '')
}

function parsed(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  return objectOf(value)
}

function objectOf(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value))
  return Object.fromEntries(Object.entries(value))
}

async function loadRecord(path: string): Promise<RunRecord> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(isRunRecord(value, path))
  return value
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false
    throw error
  }
}

interface Recorder {
  calls: Call[]
  kills: { pid: number; signal: string }[]
  out: string[]
  err: string[]
  slept: number[]
  state: string
  alive: Map<number, string>
  psQueue: string[]
  statusQueue: string[]
}

interface World extends Recorder {
  deps: Deps
}

interface WorldOptions {
  env?: Record<string, string>
  files?: string[]
  tty?: boolean
  cwd?: Record<number, string>
  comm?: Record<number, string>
  agents?: AgentSpec[]
  orcaRunning?: boolean
  exitsOnTerm?: boolean
  unit?: string | null
  run?: (call: Call, world: Recorder) => RunResult | undefined
}

function respond(call: Call, w: Recorder, o: WorldOptions): RunResult {
  const { cmd, args } = call
  if (cmd === ORCA_IDE) return respondOrca(args, w, o)
  if (cmd === 'systemd-run' || cmd === 'tohru') return ok()
  if (cmd === 'systemctl' && args.includes('is-active')) return { status: 3, stdout: '', stderr: '' }
  if (cmd === 'systemctl') return ok('orca-daemon-abc.scope loaded active running Orca daemon\n')
  throw new Error(`unexpected command: ${[cmd, ...args].join(' ')}`)
}

function respondOrca(args: readonly string[], w: Recorder, o: WorldOptions): RunResult {
  switch (args[0] ?? '') {
    case 'status':
      return ok(w.statusQueue.shift() ?? statusJson(o.orcaRunning ?? true))
    case 'worktree':
      return ok(w.psQueue.shift() ?? ps(o.agents ?? []))
    case 'bot':
      if (args[1] === 'send') return ok(JSON.stringify({ ok: true, result: { sessionId: flag(args, '--chat'), clientMessageId: 'msg-1', promptItemId: null } }))
      return ok(JSON.stringify({ ok: true, result: { bots: [{ name: 'Elma', paused: true }, { name: 'Tohru', paused: false }] } }))
    case 'agent':
      return ok(JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: flag(args, '--id'), requestId: 'req-1', delivery: 'admitted' } } }))
    case 'orchestration':
      return { status: 1, stdout: JSON.stringify({ ok: false, error: { code: 'no_active_sender_terminal', message: NO_SENDER.slice(27) } }), stderr: `error: ${NO_SENDER}\n` }
    default:
      throw new Error(`unexpected orca-ide ${args.join(' ')}`)
  }
}

function world(o: WorldOptions = {}): World {
  const state = mkdtempSync(join(tmpdir(), 'orca-restart-test-'))
  const w: Recorder = {
    calls: [],
    kills: [],
    out: [],
    err: [],
    slept: [],
    state,
    alive: new Map([
      [4242, '1000'],
      [100, '50'],
    ]),
    psQueue: [],
    statusQueue: [],
  }
  let clock = Date.UTC(2026, 11, 16, 12, 0, 0)
  const parents: Record<number, number> = { 100: 90, 90: 80, 80: 1 }
  const files = new Set(o.files ?? ['/run/user/1000/systemd/private'])
  const deps: Deps = {
    env: { XDG_STATE_HOME: state, PATH: '/bin', ...o.env },
    pid: 100,
    uid: 1000,
    username: 'jesse',
    home: HOME,
    execPath: '/nix/store/node/bin/node',
    scriptPath: '/nix/store/orca-restart/main.ts',
    run: (cmd, args, opts?: RunOptions) => {
      const call: Call = { cmd, args, ...(opts?.env === undefined ? {} : { env: opts.env }) }
      w.calls.push(call)
      return o.run?.(call, w) ?? respond(call, w, o)
    },
    sleep: async (ms) => {
      w.slept.push(ms)
      clock += ms
      await Promise.resolve()
    },
    now: () => clock,
    exists: (path) => files.has(path),
    isExecutable: (path) => path === ORCA_IDE,
    isTTY: () => o.tty ?? false,
    kill: (pid, signal) => {
      w.kills.push({ pid, signal })
      if (signal === 'SIGKILL' || (signal === 'SIGTERM' && (o.exitsOnTerm ?? true))) w.alive.delete(pid)
      return true
    },
    proc: {
      parent: (pid) => parents[pid] ?? null,
      cwd: (pid) => o.cwd?.[pid] ?? `${HOME}/projects`,
      comm: (pid) => o.comm?.[pid] ?? (pid === 100 ? 'node' : 'zsh'),
      exe: (pid) => (pid === 4242 ? ORCA_EXE : '/bin/zsh'),
      startTime: (pid) => w.alive.get(pid) ?? null,
      environ: (pid) => (pid === 4242 ? { WAYLAND_DISPLAY: 'wayland-1', PATH: '/run/current-system/sw/bin', SECRET_TOKEN: 'x', HYPRLAND_INSTANCE_SIGNATURE: 'sig' } : null),
      unit: () => (o.unit === undefined ? null : o.unit),
    },
    out: (text) => {
      w.out.push(text)
    },
    err: (text) => {
      w.err.push(text)
    },
  }
  return Object.assign(w, { deps })
}

const tohru = {
  env: { ORCA_BOT_TOOLS_TOKEN: 'token', CLAUDECODE: '1', ORCA_AGENT_SESSION_ID: SELF },
  cwd: { 90: `${HOME}/.orca/bots/tohru` },
  comm: { 90: 'claude' },
}

const out = (w: World): string => w.out.join('')
const err = (w: World): string => w.err.join('')
const ran = (w: World, cmd: string, first?: string): Call[] => w.calls.filter((c) => c.cmd === cmd && (first === undefined || c.args[0] === first))

void describe('authorization', () => {
  void test('refuses inside an agent sandbox', async () => {
    for (const o of [{ env: { AGENT_SANDBOX_INSTANCE: 'x' } }, { files: ['/.dockerenv', '/run/user/1000/systemd/private'] }, { files: [] }]) {
      const w = world({ ...tohru, ...o, env: { ...tohru.env, ...o.env } })
      assert.equal(await main(['--dry-run'], w.deps), 1)
      assert.match(err(w), /refusing inside an agent sandbox/)
      assert.equal(w.calls.length, 0)
    }
  })

  void test('refuses other bots, even with a token or from a subdirectory', async () => {
    for (const bot of ['chad', 'kanna']) {
      const w = world({ env: { ORCA_BOT_TOOLS_TOKEN: 't' }, cwd: { 90: `${HOME}/.orca/bots/${bot}/sub`, 80: `${HOME}/.orca/bots/tohru` } })
      assert.equal(await main(['--confirm-owner-requested'], w.deps), 1)
      assert.match(err(w), new RegExp(`only Tohru may restart Orca; this runs under bot ${bot}`))
      assert.equal(w.calls.length, 0)
    }
  })

  void test('refuses a bot token outside Tohru home and Tohru home without a token', async () => {
    let w = world({ env: { ORCA_BOT_TOOLS_TOKEN: 't' } })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /not started in ~\/\.orca\/bots\/tohru/)
    w = world({ cwd: { 90: `${HOME}/.orca/bots/tohru` }, tty: true })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /without ORCA_BOT_TOOLS_TOKEN/)
  })

  void test('refuses workers and other agents, by environment or ancestor', async () => {
    let w = world({ env: { ORCA_AGENT_SESSION_ID: 'x', ORCA_TERMINAL_HANDLE: 'structworker_1' }, tty: true })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /agent session \(ORCA_AGENT_SESSION_ID is set\)/)
    w = world({ comm: { 80: 'codex' }, tty: true })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /runs under the agent codex/)
  })

  void test('the owner must be at an interactive terminal', async () => {
    let w = world({ tty: false })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /interactive terminal/)
    w = world({ tty: true, env: { ORCA_TERMINAL_HANDLE: 'term_1' } })
    assert.equal(await main(['--dry-run'], w.deps), 0)
    assert.match(out(w), /as owner/)
  })

  void test('accepts Tohru on the host', async () => {
    const w = world(tohru)
    assert.equal(await main(['--dry-run'], w.deps), 0)
    assert.match(out(w), /Dry run: would restart Orca \(pid 4242, version 1\.4\.311\) as tohru/)
  })

  void test('a real restart needs --confirm-owner-requested', async () => {
    const w = world(tohru)
    assert.equal(await main([], w.deps), 1)
    assert.match(err(w), /needs --confirm-owner-requested/)
    assert.equal(w.calls.length, 0)
  })
})

void describe('arguments', () => {
  void test('defaults and validation', () => {
    const opts = parseArgs(['--dry-run'])
    assert.notEqual(opts, 'help')
    if (opts === 'help') return
    assert.deepEqual([opts.delay, opts.settleSeconds, opts.batchSize, opts.paceSeconds, opts.quitTimeout, opts.readyTimeout], [5, 10, 2, 60, 30, 90])
    assert.equal(opts.message, DEFAULT_MESSAGE)
    assert.throws(() => parseArgs(['--batch-size', '0']), /--batch-size/)
    assert.throws(() => parseArgs(['--delay', 'soon']), /--delay/)
    assert.throws(() => parseArgs(['--dry-run', '--confirm-owner-requested']), /exclude each other/)
    assert.throws(() => parseArgs(['--bogus']), /unknown argument/)
    const inline = parseArgs(['--pace-seconds=5', '--exclude-session', 'a', '--exclude-session=b'])
    assert.ok(inline !== 'help' && inline.paceSeconds === 5 && inline.excludeSessions.join() === 'a,b')
  })

  void test('usage errors exit 2 and --help exits 0', async () => {
    const w = world(tohru)
    assert.equal(await main(['--delay'], w.deps), 2)
    assert.equal(await main(['--help'], w.deps), 0)
    assert.match(out(w), /usage: orca-restart/)
  })
})

void describe('snapshot', () => {
  const agents: AgentSpec[] = [
    { id: 'work-1' },
    { id: 'work-2', bot: 'Tohru' },
    { id: 'done-1', state: 'done' },
    { id: 'done-2', state: 'done' },
    { id: 'wait-1', state: 'waiting' },
    { id: SELF },
    { id: 'paused-1', bot: 'Elma' },
    { id: 'term-1', terminal: true },
    { id: 'remote-1', hostId: 'ssh:abc' },
    { id: 'archived-1', archived: true },
    { id: 'excluded-1' },
  ]

  void test('keeps working chat agents and says why it skips the rest', () => {
    const selection = selectAgents(objectOf(parsed(ps(agents))['result']), new Set([SELF, 'excluded-1']), new Set(['elma']))
    assert.deepEqual(
      selection.resume.map((a) => a.address),
      ['orca_session_id:work-1', 'orca_session_id:work-2'],
    )
    const reasons: Record<string, string> = {}
    for (const agent of selection.skipped) reasons[agent.orcaSessionId ?? ''] = agent.reason
    assert.deepEqual(reasons, {
      'wait-1': 'waiting: needs a person',
      [SELF]: "the caller's own session",
      'paused-1': 'bot Elma is paused',
      'term-1': 'terminal agent: agent send refuses terminals; Orca reattaches its terminal and it waits for input',
      'remote-1': 'on remote host ssh:abc',
      'archived-1': 'archived workspace',
      'excluded-1': "the caller's own session",
    })
    assert.deepEqual(selection.notWorking, { done: 2 })
  })

  void test('dry run prints the plan, the schedule and issues no restart command', async () => {
    const w = world({ ...tohru, agents: [...agents, { id: 'work-3' }] })
    assert.equal(await main(['--dry-run', '--exclude-session', 'orca_session_id:excluded-1', '--pace-seconds', '30'], w.deps), 0)
    const text = out(w)
    assert.match(text, /Wake 3 agent\(s\):/)
    assert.match(text, /batch 1 at \+10s: orca_session_id:work-1, orca_session_id:work-2/)
    assert.match(text, /batch 2 at \+40s: orca_session_id:work-3/)
    assert.match(text, /Not working, left alone: 2 done\./)
    assert.equal(ran(w, 'systemd-run').length, 0)
    assert.equal(w.kills.length, 0)
    assert.ok(w.calls.every((c) => c.cmd === ORCA_IDE && ['status', 'worktree', 'bot'].includes(c.args[0] ?? '')))
    assert.equal(await exists(join(w.state, 'orca-restart')), false)
  })

  void test('dry run --json leaves the environment values out', async () => {
    const w = world({ ...tohru, agents })
    assert.equal(await main(['--dry-run', '--json'], w.deps), 0)
    const plan = parsed(out(w))
    assert.ok(Array.isArray(plan['launchEnv']) && Array.isArray(plan['resume']))
    assert.ok(plan['launchEnv'].includes('WAYLAND_DISPLAY'))
    assert.ok(!plan['launchEnv'].includes('SECRET_TOKEN'))
    assert.equal(plan['resume'].length, 3)
  })

  void test('a failed worktree ps refuses', async () => {
    const w = world({ ...tohru, run: (c) => (c.args[0] === 'worktree' ? { status: 1, stdout: '{"ok":false,"error":{"message":"runtime unreachable"}}', stderr: '' } : undefined) })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /worktree ps: runtime unreachable/)
  })

  void test('refuses when Orca reports a pid that is not Orca', async () => {
    const w = world({ ...tohru, run: (c) => (c.args[0] === 'status' ? ok(statusJson(true, 100)) : undefined) })
    assert.equal(await main(['--dry-run'], w.deps), 1)
    assert.match(err(w), /runs \/bin\/zsh/)
  })
})

async function startRestart(o: WorldOptions, args: string[] = []): Promise<{ w: World; record: RunRecord; recordPath: string }> {
  const w = world({ ...tohru, ...o })
  assert.equal(await main(['--confirm-owner-requested', ...args], w.deps), 0, err(w))
  const [launch] = ran(w, 'systemd-run')
  assert.ok(launch !== undefined)
  const recordPath = launch.args.at(-1) ?? ''
  return { w, record: await loadRecord(recordPath), recordPath }
}

void describe('start', () => {
  void test('writes the plan, takes the lock and starts a detached user unit', async () => {
    const { w, record, recordPath } = await startRestart({ agents: [{ id: 'work-1' }] })
    const [launch] = ran(w, 'systemd-run')
    assert.ok(launch !== undefined)
    const unit = `orca-restart-20261216T120000Z.service`
    assert.deepEqual(launch.args.slice(0, 5), ['--user', `--unit=${unit}`, '--collect', '--quiet', '--description=Restart Orca and wake interrupted agents (orca-restart)'])
    assert.ok(!launch.args.includes('--scope'))
    assert.deepEqual(launch.args.slice(-5), ['/nix/store/node/bin/node', '/nix/store/orca-restart/main.ts', 'worker', '--plan', recordPath])
    assert.ok(launch.args.includes(`--setenv=XDG_STATE_HOME=${w.state}`))
    assert.equal(record.outcome, 'planned')
    assert.equal(record.unit, unit)
    assert.deepEqual(record.launchEnv['WAYLAND_DISPLAY'], 'wayland-1')
    assert.equal(record.launchEnv['SECRET_TOKEN'], undefined)
    const dir = stateDir(w.deps)
    assert.equal(await readlink(join(dir, 'latest.log')), 'run-20261216T120000Z.log')
    assert.match(await readFile(join(dir, 'restart.lock'), 'utf8'), new RegExp(unit))
    assert.match(out(w), new RegExp(`Started ${unit}: Orca quits in 5s; 1 agent\\(s\\) to wake\\. Log: ${dir}/latest.log`))
    assert.equal(w.kills.length, 0)
  })

  void test('refuses while another restart holds the lock, and replaces a stale one', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'orca-restart-lock-')), 'orca-restart')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'restart.lock'), JSON.stringify({ id: 'old', unit: 'orca-restart-old.service', pid: 9, startTime: '1' }))
    const busy = world({ ...tohru, env: { ...tohru.env, XDG_STATE_HOME: dirname(dir) }, run: (c) => (c.cmd === 'systemctl' ? ok() : undefined) })
    assert.equal(await main(['--confirm-owner-requested'], busy.deps), 1)
    assert.match(err(busy), /another restart holds .*orca-restart-old\.service is still running/)
    assert.equal(ran(busy, 'systemd-run').length, 0)
    const stale = world({ ...tohru, env: { ...tohru.env, XDG_STATE_HOME: dirname(dir) } })
    assert.equal(await main(['--confirm-owner-requested'], stale.deps), 0)
    assert.match(err(stale), /removing stale lock/)
  })

  void test('releases the lock when systemd-run fails', async () => {
    const w = world({ ...tohru, run: (c) => (c.cmd === 'systemd-run' ? { status: 1, stdout: '', stderr: 'Failed to connect to bus' } : undefined) })
    assert.equal(await main(['--confirm-owner-requested'], w.deps), 1)
    assert.match(err(w), /systemd-run failed \(exit 1\): Failed to connect to bus/)
    assert.equal(await exists(join(stateDir(w.deps), 'restart.lock')), false)
  })

  void test('refuses when Orca is not running', async () => {
    const w = world({ ...tohru, orcaRunning: false })
    assert.equal(await main(['--confirm-owner-requested'], w.deps), 1)
    assert.match(err(w), /Orca isn't running/)
  })
})

async function runWorker(o: WorldOptions, args: string[] = [], prepare?: (w: World) => void): Promise<{ w: World; record: RunRecord; code: number }> {
  const { w: starter, record: planned, recordPath } = await startRestart(o, args)
  const w = world({ ...o, env: { XDG_STATE_HOME: starter.state, INVOCATION_ID: 'abc' }, unit: planned.unit })
  prepare?.(w)
  const code = await main(['worker', '--plan', recordPath], w.deps)
  return { w, record: await loadRecord(recordPath), code }
}

void describe('worker', () => {
  void test('quits gracefully, relaunches outside its unit, waits for readiness and wakes in paced batches', async () => {
    const agents: AgentSpec[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]
    const { w, record, code } = await runWorker({ agents }, ['--batch-size', '2', '--pace-seconds', '60'], (worker) => {
      worker.statusQueue.push(statusJson(true), statusJson(false), statusJson(false), statusJson(true, 5555))
      worker.psQueue.push(
        ps([{ id: 'a', state: 'done' }, { id: 'b', state: 'done' }]),
        ps([{ id: 'c', state: 'working' }, { id: 'd' , state: 'done' }]),
        ps([{ id: 'e', state: 'done' }]),
      )
    })
    assert.equal(code, 0, JSON.stringify(record.steps, null, 1))
    assert.equal(record.outcome, 'succeeded')
    assert.deepEqual(w.kills, [{ pid: 4242, signal: 'SIGTERM' }])
    const [scope] = ran(w, 'systemd-run')
    assert.ok(scope !== undefined)
    assert.deepEqual(scope.args, ['--user', '--scope', `--unit=app-orca-ide-restart-${record.id}`, '--slice=app.slice', '--collect', '--quiet', '--', ORCA_IDE, 'open', '--json'])
    const env = scope.env ?? {}
    assert.equal(env['WAYLAND_DISPLAY'], 'wayland-1')
    assert.equal(env['HYPRLAND_INSTANCE_SIGNATURE'], 'sig')
    assert.equal(env['SECRET_TOKEN'], undefined)
    const sends = ran(w, ORCA_IDE, 'agent').map((c) => c.args[3])
    assert.deepEqual(sends, ['orca_session_id:a', 'orca_session_id:b', 'orca_session_id:d', 'orca_session_id:e'])
    assert.ok(ran(w, ORCA_IDE, 'agent').every((c) => c.args.includes(DEFAULT_MESSAGE)))
    assert.deepEqual(record.woken.find((x) => x.address === 'orca_session_id:c'), { address: 'orca_session_id:c', result: 'skipped: already working' })
    assert.deepEqual(w.slept.filter((ms) => ms >= 5000), [5000, 10_000, 60_000, 60_000])
    const order = w.calls.map((c) => (c.cmd === 'systemd-run' ? 'launch' : c.args[0] === 'agent' ? 'send' : '')).filter((x) => x !== '')
    assert.equal(order[0], 'launch')
    assert.equal(await exists(record.paths.lock), false)
    const log = await readFile(record.paths.log, 'utf8')
    assert.match(log, /sending SIGTERM to Orca \(pid 4242/)
    assert.match(log, /daemon scopes left running for the new Orca to reattach: orca-daemon-abc\.scope/)
    assert.match(log, /Orca is running \(pid 5555/)
    assert.match(log, /orca_session_id:c is already working; not waking it/)
    assert.match(log, /Orca restarted\. Woke 4 agent\(s\); skipped 0\./)
    const [report] = ran(w, ORCA_IDE, 'bot').filter((c) => c.args[1] === 'send')
    assert.deepEqual(report?.args.slice(0, 5), ['bot', 'send', '--bot', 'Tohru', '--chat'])
    assert.equal(flag(report?.args ?? [], '--chat'), SELF)
    assert.equal(ran(w, 'tohru').length, 0)
  })

  void test('escalates to SIGKILL when Orca ignores SIGTERM', async () => {
    const { w, record, code } = await runWorker({ agents: [], exitsOnTerm: false }, ['--quit-timeout', '3'], (worker) => {
      worker.statusQueue.push(statusJson(true), statusJson(true, 6000))
    })
    assert.equal(code, 0)
    assert.deepEqual(w.kills, [
      { pid: 4242, signal: 'SIGTERM' },
      { pid: 4242, signal: 'SIGKILL' },
    ])
    assert.ok(record.steps.some((s) => !s.ok && s.detail.includes('still running after 3s; sending SIGKILL')))
  })

  void test('--no-resume restarts without waking anyone', async () => {
    const { w, record, code } = await runWorker({ agents: [{ id: 'a' }] }, ['--no-resume'])
    assert.equal(code, 0)
    assert.equal(ran(w, ORCA_IDE, 'agent').length, 0)
    assert.equal(ran(w, 'systemd-run').length, 1)
    assert.ok(record.steps.some((s) => s.detail === 'skipped (--no-resume)'))
  })

  void test('fails, logs and alerts when the new Orca never reports running', async () => {
    const { w, record, code } = await runWorker({ agents: [{ id: 'a' }] }, ['--ready-timeout', '10', '--notify-chat', 'chat-1'], (worker) => {
      worker.statusQueue.push(statusJson(true), ...Array.from({ length: 20 }, () => statusJson(false)))
    })
    assert.equal(code, 1)
    assert.equal(record.outcome, 'failed')
    assert.equal(ran(w, ORCA_IDE, 'agent').length, 0)
    assert.equal(ran(w, ORCA_IDE, 'orchestration').length, 0)
    const reports = ran(w, ORCA_IDE, 'bot').filter((c) => c.args[1] === 'send')
    assert.equal(reports.length, 1)
    assert.equal(flag(reports[0]?.args ?? [], '--chat'), 'chat-1')
    assert.match(flag(reports[0]?.args ?? [], '--text'), /^\[orca-restart\] Orca restart failed: Orca did not report running within 10s/)
    assert.equal(record.notification?.result, 'delivered')
    const [alert] = ran(w, 'tohru')
    assert.deepEqual(alert?.args.slice(0, 6), ['assistant', 'alert', '--chat', 'chat-1', '--title', 'Orca restart failed'])
    assert.equal(await exists(record.paths.lock), false)
    assert.match(await readFile(record.paths.log, 'utf8'), /ERROR done: Orca did not report running/)
  })

  void test('a failed send is recorded and the rest continue', async () => {
    const { record, code } = await runWorker(
      { agents: [{ id: 'a' }, { id: 'b' }], run: (c) => (c.args[0] === 'agent' && c.args[3] === 'orca_session_id:a' ? { status: 1, stdout: '{"ok":false,"error":{"message":"no such chat"}}', stderr: '' } : undefined) },
      [],
      (worker) => {
        worker.psQueue.push(ps([]))
      },
    )
    assert.equal(code, 0)
    assert.deepEqual(record.woken, [
      { address: 'orca_session_id:a', result: 'failed: orca-ide agent send: no such chat' },
      { address: 'orca_session_id:b', result: 'woken' },
    ])
  })

  void test('the worker runs only as its own transient unit and only once', async () => {
    const { w: starter, record, recordPath } = await startRestart({})
    let w = world({ env: { XDG_STATE_HOME: starter.state }, unit: record.unit })
    assert.equal(await main(['worker', '--plan', recordPath], w.deps), 1)
    assert.match(err(w), /runs only as orca-restart-/)
    w = world({ env: { XDG_STATE_HOME: starter.state, INVOCATION_ID: 'x' }, unit: 'other.service' })
    assert.equal(await main(['worker', '--plan', recordPath], w.deps), 1)
    w = world({ env: { XDG_STATE_HOME: starter.state, INVOCATION_ID: 'x' }, unit: record.unit })
    assert.equal(await main(['worker', '--plan', '/tmp/run-1Z.json'], w.deps), 1)
    assert.match(err(w), /must be a run record in/)
    assert.equal(await main(['worker', '--plan', recordPath], w.deps), 0)
    assert.equal(await main(['worker', '--plan', recordPath], w.deps), 1)
    assert.match(err(w), /already ran \(succeeded\)/)
    assert.equal(w.kills.length, 1)
  })

  void test('refuses to signal a pid that is no longer Orca', async () => {
    const { w, record, code } = await runWorker({}, [], (worker) => {
      worker.statusQueue.push(statusJson(true, 100))
    })
    assert.equal(code, 1)
    assert.equal(w.kills.length, 0)
    assert.equal(ran(w, 'systemd-run').length, 0)
    assert.ok(record.steps.some((s) => s.detail.includes('pid 100 runs /bin/zsh, not Orca')))
  })
})

const reportSends = (w: World): Call[] => w.calls.filter((c) => c.cmd === ORCA_IDE && ((c.args[0] === 'bot' && c.args[1] === 'send') || c.args[0] === 'agent'))
const bareWorkerEnv = (w: World): void => {
  assert.equal(w.deps.env['ORCA_TERMINAL_HANDLE'], undefined)
  assert.equal(w.deps.env['ORCA_AGENT_SESSION_ID'], undefined)
}

void describe('report', () => {
  void test('a detached run from the Home Chat reports once to that chat and asks it to update the item', async () => {
    const { w, record, code } = await runWorker({ agents: [{ id: 'a' }] }, ['--item', '#1212'], (worker) => {
      bareWorkerEnv(worker)
      worker.psQueue.push(ps([{ id: 'a', state: 'done' }]))
    })
    assert.equal(code, 0)
    assert.equal(record.notify?.chat, SELF)
    assert.equal(record.notify?.origin, 'caller')
    assert.match(record.notify?.requestId ?? '', REQUEST_ID)
    const reports = ran(w, ORCA_IDE, 'bot').filter((c) => c.args[1] === 'send')
    assert.equal(reports.length, 1)
    const args = reports[0]?.args ?? []
    assert.deepEqual([flag(args, '--bot'), flag(args, '--chat'), flag(args, '--request-id')], ['Tohru', SELF, record.notify?.requestId])
    const text = flag(args, '--text')
    assert.match(text, /^\[orca-restart\] Orca restarted\. Woke 1 agent\(s\)/)
    assert.match(text, /update item #1212 with this outcome\. The restart interrupted your turn/)
    assert.match(text, /automated report of run 20261216T120000Z, not a new request from Jesse\.$/)
    assert.equal(ran(w, ORCA_IDE, 'orchestration').length, 0)
    assert.deepEqual(ran(w, ORCA_IDE, 'agent').map((c) => flag(c.args, '--id')), ['orca_session_id:a'])
    assert.equal(record.notification?.route, 'bot send')
    assert.equal(record.notification?.result, 'delivered')
    assert.equal(ran(w, 'tohru').length, 0)
    assert.match(await readFile(record.paths.log, 'utf8'), /notify: bot send: delivered to Tohru's chat aaaaaaaa-.* \(message msg-1, request \d{13}-/)
  })

  void test('a group room origin falls back to its member session once', async () => {
    const { w, record, code } = await runWorker(
      {
        env: { ...tohru.env, ORCA_AGENT_SESSION_ID: GROUP_MEMBER },
        run: (c) => (c.args[0] === 'bot' && c.args[1] === 'send' ? fail('invalid_argument', 'Chat is closed or does not belong to this bot') : undefined),
      },
      ['--item', '1212'],
    )
    assert.equal(code, 0)
    const sends = reportSends(w)
    assert.deepEqual(
      sends.map((c) => `${c.args[0]} ${c.args[1]} ${flag(c.args, '--chat') || flag(c.args, '--id')}`),
      [`bot send ${GROUP_MEMBER}`, `agent send orca_session_id:${GROUP_MEMBER}`],
    )
    assert.match(flag(sends[1]?.args ?? [], '--text'), /^\[orca-restart\] Orca restarted\..*item #1212/)
    assert.equal(record.notification?.route, 'agent send')
    assert.equal(record.notification?.result, 'delivered')
    assert.equal(ran(w, 'tohru').length, 0)
  })

  void test('an unconfirmed direct send retries with the same request ID and never switches route', async () => {
    let attempts = 0
    const { w, record } = await runWorker({
      run: (c) => {
        if (c.args[0] !== 'bot' || c.args[1] !== 'send') return undefined
        attempts++
        return attempts === 1 ? fail('runtime_timeout', 'timed out') : attempts === 2 ? { status: 124, stdout: '', stderr: 'killed' } : undefined
      },
    })
    const sends = reportSends(w)
    assert.equal(sends.length, 3)
    assert.ok(sends.every((c) => c.args[1] === 'send' && c.args[0] === 'bot'))
    assert.equal(new Set(sends.map((c) => flag(c.args, '--request-id'))).size, 1)
    assert.equal(record.notification?.result, 'delivered')
    assert.equal(ran(w, 'tohru').length, 0)
  })

  void test('a report that stays unconfirmed is not resent by another route and raises the desktop alert', async () => {
    const { w, record, code } = await runWorker({ run: (c) => (c.args[0] === 'bot' && c.args[1] === 'send' ? fail('runtime_unavailable', 'Orca is not running') : undefined) })
    assert.equal(code, 0)
    assert.equal(reportSends(w).length, 3)
    assert.equal(ran(w, ORCA_IDE, 'agent').length, 0)
    assert.equal(record.notification?.result, 'failed')
    assert.match(record.notification?.detail ?? '', /not resending by another route/)
    const [alert] = ran(w, 'tohru')
    assert.deepEqual(alert?.args.slice(0, 6), ['assistant', 'alert', '--chat', SELF, '--title', 'Orca restarted'])
    assert.match(alert?.args.at(-1) ?? '', /The report to chat aaaaaaaa-0000-0000-0000-000000000000 was not delivered\./)
  })

  void test('an unconfirmed session send only replays its own request', async () => {
    let attempts = 0
    const { w, record } = await runWorker({
      run: (c) => {
        if (c.args[0] === 'bot' && c.args[1] === 'send') return fail('invalid_argument', 'Chat is closed or does not belong to this bot')
        if (c.args[0] !== 'agent') return undefined
        attempts++
        return attempts === 1 ? fail('runtime_timeout', 'timed out', { orchestrationRequestId: 'req-9' }) : undefined
      },
    })
    const agentSends = ran(w, ORCA_IDE, 'agent')
    assert.equal(agentSends.length, 2)
    assert.equal(flag(agentSends[0]?.args ?? [], '--retry-request'), '')
    assert.equal(flag(agentSends[1]?.args ?? [], '--retry-request'), 'req-9')
    assert.equal(record.notification?.result, 'delivered')
  })

  void test('a refused session send fails once and alerts', async () => {
    const { w, record } = await runWorker({
      run: (c) =>
        c.args[0] === 'bot' && c.args[1] === 'send'
          ? fail('invalid_argument', 'Chat is closed or does not belong to this bot')
          : c.args[0] === 'agent'
            ? ok(JSON.stringify({ ok: true, result: { status: 'refused', code: 'terminal_agent', message: 'Terminal agents are refused' } }))
            : undefined,
    })
    assert.equal(ran(w, ORCA_IDE, 'agent').length, 1)
    assert.equal(record.notification?.result, 'failed')
    assert.equal(ran(w, 'tohru').length, 1)
  })

  void test('--notify-chat for a chat that was working wakes it only with the report', async () => {
    const { w, record } = await runWorker({ agents: [{ id: 'home-2' }, { id: 'b' }] }, ['--notify-chat', 'orca_session_id:home-2'], (worker) => {
      worker.psQueue.push(ps([{ id: 'b', state: 'done' }]))
    })
    assert.deepEqual(record.resume.map((a) => a.address), ['orca_session_id:b'])
    assert.equal(record.skipped.find((a) => a.address === 'orca_session_id:home-2')?.reason, 'gets the restart report instead')
    const sends = reportSends(w).map((c) => `${c.args[0]} ${flag(c.args, '--chat') || flag(c.args, '--id')}`)
    assert.deepEqual(sends, ['agent orca_session_id:b', 'bot home-2'])
    assert.doesNotMatch(flag(reportSends(w)[1]?.args ?? [], '--text'), /interrupted your turn/)
  })

  void test('a paused bot is not woken; the desktop alert carries the outcome', async () => {
    const { w, record } = await runWorker({}, ['--notify-bot', 'Elma', '--notify-chat', 'elma-home'])
    assert.equal(reportSends(w).length, 0)
    assert.match(record.notification?.detail ?? '', /bot Elma is paused/)
    assert.equal(ran(w, 'tohru').length, 1)
  })

  void test('the owner at a terminal gets a report only with --notify-chat', async () => {
    let started = await startRestart({ env: { ORCA_TERMINAL_HANDLE: 'term_1' }, tty: true, cwd: {}, comm: {} })
    assert.equal(started.record.notify, null)
    assert.match(await readFile(started.record.paths.log, 'utf8'), /Report: no chat to report to/)
    started = await startRestart({ env: { ORCA_TERMINAL_HANDLE: 'term_1' }, tty: true, cwd: {}, comm: {} }, ['--notify-chat', 'home-1'])
    assert.equal(started.record.notify?.origin, 'notify-chat')
  })

  void test('rejects a malformed --item or --notify-chat', () => {
    assert.throws(() => parseArgs(['--item', 'abc']), /--item/)
    assert.throws(() => parseArgs(['--notify-chat', '--json']), /--notify-chat/)
  })
})

void describe('stub executables', () => {
  void test('drives stub orca-ide, systemd-run and systemctl through real processes', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'orca-restart-bin-'))
    const logFile = join(bin, 'calls.log')
    const stub = async (name: string, body: string): Promise<void> => {
      await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >>${logFile}\n${body}\n`)
      await chmod(join(bin, name), 0o755)
    }
    await stub('orca-ide', `case "$1" in
  status) echo '${statusJson(true)}' ;;
  worktree) cat ${join(bin, 'ps.json')} ;;
  bot) echo '{"ok":true,"result":{"bots":[]}}' ;;
  *) exit 9 ;;
esac`)
    await stub('systemd-run', 'exit 0')
    await stub('systemctl', 'exit 3')
    await writeFile(join(bin, 'ps.json'), ps([{ id: 'x' }, { id: 'y', state: 'done' }]))
    const w = world({ ...tohru, env: { ...tohru.env, PATH: `${bin}:/usr/bin:/bin` } })
    w.deps.run = (cmd, args, opts) => spawnRun(cmd === ORCA_IDE ? join(bin, 'orca-ide') : join(bin, cmd), args, opts)
    assert.equal(await main(['--dry-run'], w.deps), 0, err(w))
    assert.match(out(w), /Wake 1 agent\(s\):\n {2}orca_session_id:x/)
    assert.equal(await main(['--confirm-owner-requested', '--delay', '1'], w.deps), 0, err(w))
    const calls = await readFile(logFile, 'utf8')
    assert.match(calls, /^systemd-run --user --unit=orca-restart-\S+\.service --collect/m)
    assert.doesNotMatch(calls, /open/)
  })

  void test('a detached worker with no terminal reports once through stub processes', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'orca-restart-bin-'))
    const logFile = join(bin, 'calls.log')
    const stub = async (name: string, body: string): Promise<void> => {
      await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s|%s|%s\\n' "${name}" "\${ORCA_TERMINAL_HANDLE:-none}" "$*" >>${logFile}\n${body}\n`)
      await chmod(join(bin, name), 0o755)
    }
    await stub('orca-ide', `case "$1 $2" in
  status*) echo '${statusJson(true)}' ;;
  worktree*) echo '${ps([])}' ;;
  "bot list") echo '{"ok":true,"result":{"bots":[{"name":"Tohru","paused":false}]}}' ;;
  "bot send") echo '{"ok":true,"result":{"sessionId":"${SELF}","clientMessageId":"m1"}}' ;;
  "orchestration send") echo "error: ${NO_SENDER}" >&2; exit 1 ;;
  *) exit 9 ;;
esac`)
    await stub('systemd-run', 'exit 0')
    await stub('systemctl', 'exit 3')
    await stub('tohru', 'exit 0')
    const toStub = (cmd: string): string => join(bin, cmd === ORCA_IDE ? 'orca-ide' : cmd)
    const starter = world({ ...tohru, env: { ...tohru.env, ORCA_TERMINAL_HANDLE: 'term_tohru' } })
    starter.deps.run = (cmd, args, opts) => spawnRun(toStub(cmd), args, opts)
    assert.equal(await main(['--confirm-owner-requested', '--item', '1212'], starter.deps), 0, err(starter))
    const recordPath = (await readFile(logFile, 'utf8')).match(/--plan (\S+)/)?.[1] ?? ''
    const planned = await loadRecord(recordPath)
    const w = world({ env: { XDG_STATE_HOME: starter.state, INVOCATION_ID: 'x' }, unit: planned.unit })
    w.deps.run = (cmd, args, opts) => spawnRun(toStub(cmd), args, { ...opts, env: { PATH: '/usr/bin:/bin', ...opts?.env } })
    assert.equal(await main(['worker', '--plan', recordPath], w.deps), 0)
    const calls = (await readFile(logFile, 'utf8')).split('\n').filter((line) => line.startsWith('orca-ide|') && / send /.test(` ${line.split('|')[2] ?? ''} `))
    assert.equal(calls.length, 1)
    assert.match(calls[0] ?? '', new RegExp(`^orca-ide\\|none\\|bot send --bot Tohru --chat ${SELF} --text \\[orca-restart\\] Orca restarted\\..*item #1212.* --request-id \\d{13}-[0-9a-f]{32} --json$`))
    const record = await loadRecord(recordPath)
    assert.equal(record.notification?.result, 'delivered')
    assert.equal(await main(['worker', '--plan', recordPath], w.deps), 1)
    assert.equal((await readFile(logFile, 'utf8')).split('\n').filter((line) => line.includes('|bot send ')).length, 1)
    assert.doesNotMatch(await readFile(logFile, 'utf8'), /^tohru\|/m)
  })

  void test('the real entry point refuses in a sandbox and prints help', () => {
    const run = (args: string[], env: Record<string, string>) =>
      spawnSync(process.execPath, [join(here, 'main.ts'), ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: tmpdir(), ...env } })
    const refused = run(['--dry-run'], { AGENT_SANDBOX_INSTANCE: '1' })
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /refusing inside an agent sandbox: AGENT_SANDBOX_INSTANCE is set/)
    const help = run(['--help'], {})
    assert.equal(help.status, 0)
    assert.match(help.stdout, /--confirm-owner-requested/)
    const worker = run(['worker', '--plan', '/nonexistent'], { AGENT_SANDBOX_INSTANCE: '1' })
    assert.equal(worker.status, 1)
  })
})
