import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const USAGE = `usage: orca-restart --confirm-owner-requested [options]
       orca-restart --dry-run [options]

Restart the desktop Orca from outside its process tree and wake the chat
agents a restart interrupts. Only Tohru, or Jesse in an interactive terminal,
may run it, and only when Jesse asked for the restart.

The command checks who runs it, snapshots the agents, writes a plan under
$XDG_STATE_HOME/orca-restart and starts the transient user unit
orca-restart-<id>.service, then returns. The unit waits --delay seconds, quits
Orca (SIGTERM to its main process, SIGKILL after --quit-timeout), starts it
again with \`orca-ide open\` in its own scope, app-orca-ide-restart-<id>.scope,
waits for \`orca-ide status\` to report it running, then wakes the agents in
paced batches with \`orca-ide agent send\`. Orca's terminal daemon keeps running
across the restart, as on a plain Quit; the new Orca reattaches to it.

Woken: chat agents (structured sessions) on this computer that were working.
Not woken: the caller's own chat, agents that were done, idle or waiting on a
person, agents of paused bots, terminal agents (\`agent send\` refuses
terminals; Orca reattaches their terminal and they wait for input), and agents
on remote hosts. A chat that is working again before its batch is skipped.

When Orca is back, the unit reports the outcome once to the chat that asked
for the restart (a Home Chat, another chat or a group room's member session),
or to --notify-chat, which wakes that chat to verify Orca and update --item.
The unit has no Orca identity of its own, so it posts through the owner's
direct chat route (\`orca-ide bot send\` with a fixed request ID, so a retry
never posts twice), falling back to \`orca-ide agent send\` for a session that
is not one of the bot's own chats. The report names orca-restart as its
sender. A failed restart, or a report that could not be delivered, also shows
a desktop alert (\`tohru assistant alert\`).

  --dry-run                    print the snapshot and schedule, change nothing
  --confirm-owner-requested    required for a real restart: Jesse asked for it
  --delay SECONDS              wait before quitting Orca (default 5)
  --quit-timeout SECONDS       wait for Orca to exit before SIGKILL (default 30)
  --ready-timeout SECONDS      wait for the new Orca to report running (default 90)
  --settle-seconds SECONDS     wait after Orca is ready before waking (default 10)
  --batch-size N               agents woken per batch (default 2)
  --pace-seconds SECONDS       wait between batches (default 60)
  --no-resume                  restart only; wake nobody
  --exclude-session ID         never wake this orca_session_id (repeatable);
                               the caller's ORCA_AGENT_SESSION_ID always is
  --exclude-terminal HANDLE    never wake this pane or terminal (repeatable);
                               the caller's ORCA_TERMINAL_HANDLE always is
  --message TEXT               the text sent to each woken agent
  --notify-chat ID             report the outcome to this chat instead of the
                               caller's own (ORCA_AGENT_SESSION_ID)
  --notify-bot NAME            the bot owning that chat (default Tohru)
  --item N                     the item the restart is for; the report asks
                               the chat to verify Orca and update it
  --orca-ide PATH              the Orca CLI (default /etc/profiles/per-user/$USER/bin/orca-ide)
  --json                       print the plan as JSON
  -h, --help                   show this help

The run's log is $XDG_STATE_HOME/orca-restart/latest.log, and its record is
run-<id>.json beside it.

Exit status: 0 on success, 1 when refused or failed, 2 on a usage error.`

export const DEFAULT_MESSAGE =
  'Orca restarted to apply an update and interrupted your previous turn. Check your current state and continue where you left off.'

export interface RunOptions { env?: Record<string, string>; timeoutMs?: number }
export interface RunResult { status: number; stdout: string; stderr: string }

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export function spawnRun(cmd: string, args: readonly string[], opts: RunOptions = {}): RunResult {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    env: opts.env ?? process.env,
    timeout: opts.timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const failure = result.error === undefined ? '' : `${cmd}: ${result.error.message}\n`
  return { status: result.status ?? 127, stdout: result.stdout, stderr: `${failure}${result.stderr}` }
}

export interface ProcReader {
  parent: (pid: number) => number | null
  cwd: (pid: number) => string | null
  comm: (pid: number) => string | null
  exe: (pid: number) => string | null
  startTime: (pid: number) => string | null
  environ: (pid: number) => Record<string, string> | null
  unit: (pid: number) => string | null
}

export interface Deps {
  env: Record<string, string | undefined>
  pid: number
  uid: number
  username: string
  home: string
  execPath: string
  scriptPath: string
  run: (cmd: string, args: readonly string[], opts?: RunOptions) => RunResult
  sleep: (ms: number) => Promise<void>
  now: () => number
  exists: (path: string) => boolean
  isExecutable: (path: string) => boolean
  isTTY: () => boolean
  kill: (pid: number, signal: NodeJS.Signals) => boolean
  proc: ProcReader
  out: (text: string) => void
  err: (text: string) => void
}

export interface Options {
  dryRun: boolean
  confirmed: boolean
  delay: number
  quitTimeout: number
  readyTimeout: number
  settleSeconds: number
  batchSize: number
  paceSeconds: number
  resume: boolean
  excludeSessions: string[]
  excludeTerminals: string[]
  message: string
  notifyChat: string | null
  notifyBot: string
  item: string | null
  orcaIde: string | null
  json: boolean
}

export class UsageError extends Error {}
export class Refusal extends Error {}

const SANDBOX_FILES = ['/.dockerenv', '/run/.containerenv']
const AGENT_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_SANDBOX',
  'OPENCODE',
  'GEMINI_CLI',
  'ORCA_AGENT_SESSION_ID',
  'ORCA_STRUCTURED_SESSION',
]
const AGENT_COMMANDS = new Set(['claude', 'codex', 'opencode', 'opencode2', 'agy', 'antigravity', 'gemini'])
const LAUNCH_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALE_ARCHIVE',
  'TZ',
  'TZDIR',
  'WAYLAND_DISPLAY',
  'DISPLAY',
  'XAUTHORITY',
  'HYPRLAND_INSTANCE_SIGNATURE',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE',
  'XDG_SESSION_DESKTOP',
  'XDG_SESSION_ID',
  'XDG_SEAT',
  'XDG_VTNR',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_DIRS',
  'XDG_DATA_DIRS',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'SSH_AUTH_SOCK',
  'NIX_PROFILES',
  'NIXOS_OZONE_WL',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'GTK_THEME',
  'XCURSOR_THEME',
  'XCURSOR_SIZE',
  'HYPRCURSOR_THEME',
  'HYPRCURSOR_SIZE',
  'QT_QPA_PLATFORM',
  'QT_QPA_PLATFORMTHEME',
]
const SESSION_PREFIX = 'orca_session_id:'
const STRUCTURED_PANE = 'structured-agent-session'
const POLL_MS = 500

function positiveNumber(flag: string, raw: string, { integer = false, min = 0 } = {}): number {
  const n = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new UsageError(`${flag} needs ${integer ? 'an integer' : 'a number'} of at least ${min}, not ${JSON.stringify(raw)}`)
  }
  return n
}

export function parseArgs(argv: readonly string[]): Options | 'help' {
  const opts: Options = {
    dryRun: false,
    confirmed: false,
    delay: 5,
    quitTimeout: 30,
    readyTimeout: 90,
    settleSeconds: 10,
    batchSize: 2,
    paceSeconds: 60,
    resume: true,
    excludeSessions: [],
    excludeTerminals: [],
    message: DEFAULT_MESSAGE,
    notifyChat: null,
    notifyBot: 'Tohru',
    item: null,
    orcaIde: null,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    const value = (): string => {
      if (inline !== undefined) return inline
      const next = argv[++i]
      if (next === undefined) throw new UsageError(`${flag} needs a value`)
      return next
    }
    switch (flag) {
      case '-h':
      case '--help':
        return 'help'
      case '--dry-run':
        opts.dryRun = true
        break
      case '--confirm-owner-requested':
        opts.confirmed = true
        break
      case '--no-resume':
        opts.resume = false
        break
      case '--json':
        opts.json = true
        break
      case '--delay':
        opts.delay = positiveNumber(flag, value())
        break
      case '--quit-timeout':
        opts.quitTimeout = positiveNumber(flag, value(), { min: 1 })
        break
      case '--ready-timeout':
        opts.readyTimeout = positiveNumber(flag, value(), { min: 1 })
        break
      case '--settle-seconds':
        opts.settleSeconds = positiveNumber(flag, value())
        break
      case '--batch-size':
        opts.batchSize = positiveNumber(flag, value(), { integer: true, min: 1 })
        break
      case '--pace-seconds':
        opts.paceSeconds = positiveNumber(flag, value())
        break
      case '--exclude-session':
        opts.excludeSessions.push(value())
        break
      case '--exclude-terminal':
        opts.excludeTerminals.push(value())
        break
      case '--message': {
        const text = value()
        if (text.trim() === '') throw new UsageError('--message needs text')
        opts.message = text
        break
      }
      case '--notify-chat': {
        const chat = bareSession(value().trim())
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(chat)) throw new UsageError(`--notify-chat needs a chat id, not ${JSON.stringify(chat)}`)
        opts.notifyChat = chat
        break
      }
      case '--notify-bot':
        opts.notifyBot = value()
        break
      case '--item': {
        const item = value().replace(/^#/, '')
        if (!/^[1-9]\d{0,9}$/.test(item)) throw new UsageError(`--item needs an item number, not ${JSON.stringify(item)}`)
        opts.item = item
        break
      }
      case '--orca-ide':
        opts.orcaIde = value()
        break
      default:
        throw new UsageError(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  if (opts.dryRun && opts.confirmed) throw new UsageError('--dry-run and --confirm-owner-requested exclude each other')
  return opts
}

export function sandboxReason(deps: Deps): string | null {
  for (const [key, value] of Object.entries(deps.env)) {
    if (key.startsWith('AGENT_SANDBOX') && value !== undefined && value !== '') return `${key} is set`
  }
  if ((deps.env['container'] ?? '') !== '') return 'the container variable is set'
  for (const file of SANDBOX_FILES) {
    if (deps.exists(file)) return `${file} exists`
  }
  const bus = `/run/user/${deps.uid}/systemd/private`
  if (!deps.exists(bus)) return `the host's systemd user manager is missing (${bus})`
  return null
}

interface Ancestor { pid: number; cwd: string | null; comm: string | null }

function ancestors(deps: Deps): Ancestor[] {
  const chain: Ancestor[] = []
  let pid: number | null = deps.pid
  for (let depth = 0; pid !== null && pid > 1 && depth < 64; depth++) {
    chain.push({ pid, cwd: deps.proc.cwd(pid), comm: deps.proc.comm(pid) })
    pid = deps.proc.parent(pid)
  }
  return chain
}

export type Caller = 'tohru' | 'owner'

function botHomes(deps: Deps, chain: Ancestor[]): Set<string> {
  const botsDir = join(deps.home, '.orca', 'bots')
  const bots = new Set<string>()
  for (const { cwd } of chain) {
    if (cwd !== null && (cwd === botsDir || cwd.startsWith(`${botsDir}/`))) {
      const name = cwd.slice(botsDir.length + 1).split('/')[0] ?? ''
      bots.add(name === '' ? '(bots directory)' : name)
    }
  }
  return bots
}

function agentMarker(deps: Deps, chain: Ancestor[]): string | null {
  const key = AGENT_ENV.find((name) => (deps.env[name] ?? '') !== '')
  if (key !== undefined) return `this is an agent session (${key} is set)`
  const agent = chain.find(({ comm }) => comm !== null && AGENT_COMMANDS.has(comm))
  return agent === undefined ? null : `this runs under the agent ${agent.comm ?? ''} (pid ${agent.pid})`
}

export function authorize(deps: Deps): Caller {
  const sandbox = sandboxReason(deps)
  if (sandbox !== null) throw new Refusal(`refusing inside an agent sandbox: ${sandbox}`)
  const chain = ancestors(deps)
  const bots = botHomes(deps, chain)
  const others = [...bots].filter((bot) => bot !== 'tohru')
  if (others.length > 0) throw new Refusal(`only Tohru may restart Orca; this runs under bot ${others.join(', ')}`)
  if ((deps.env['ORCA_BOT_TOOLS_TOKEN'] ?? '') !== '') {
    if (!bots.has('tohru')) {
      throw new Refusal('only Tohru may restart Orca; this bot session was not started in ~/.orca/bots/tohru')
    }
    return 'tohru'
  }
  if (bots.has('tohru')) throw new Refusal("Tohru's home without ORCA_BOT_TOOLS_TOKEN: not a Tohru session")
  const marker = agentMarker(deps, chain)
  if (marker !== null) throw new Refusal(`only Tohru may restart Orca; ${marker}`)
  if (!deps.isTTY()) throw new Refusal('outside Tohru, run it yourself from an interactive terminal')
  return 'owner'
}

export interface Agent {
  address: string | null
  orcaSessionId: string | null
  paneKey: string
  state: string
  agentType: string
  title: string
  worktreeId: string
  worktreePath: string
  bot: string | null
}

export type Skipped = Agent & { reason: string }

export interface Selection {
  resume: Agent[]
  skipped: Skipped[]
  notWorking: Record<string, number>
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

export function parseJson(text: string, what: string): JsonObject {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`${what}: output is not JSON`, { cause: error })
  }
  if (!isObject(parsed)) throw new TypeError(`${what}: output is not a JSON object`)
  if (parsed['ok'] !== true) {
    const error = isObject(parsed['error']) ? (str(parsed['error']['message']) ?? 'unknown error') : 'ok is not true'
    throw new Error(`${what}: ${error}`)
  }
  return isObject(parsed['result']) ? parsed['result'] : {}
}

type ListedAgent = Agent & { hostId: string | null; archived: boolean }

export function listAgents(psResult: JsonObject): ListedAgent[] {
  const worktrees = psResult['worktrees']
  if (!Array.isArray(worktrees)) throw new TypeError('worktree ps: result.worktrees is not a list')
  const agents: ListedAgent[] = []
  for (const worktree of worktrees) {
    if (!isObject(worktree) || !Array.isArray(worktree['agents'])) continue
    for (const agent of worktree['agents']) {
      if (!isObject(agent)) continue
      agents.push({
        address: str(agent['address']),
        orcaSessionId: str(agent['orcaSessionId']),
        paneKey: str(agent['paneKey']) ?? '',
        state: str(agent['state']) ?? 'unknown',
        agentType: str(agent['agentType']) ?? 'unknown',
        title: str(agent['displayName']) ?? str(agent['conversationName']) ?? str(agent['taskTitle']) ?? '',
        worktreeId: str(worktree['worktreeId']) ?? '',
        worktreePath: str(worktree['path']) ?? '',
        bot: str(worktree['bot']),
        hostId: str(worktree['hostId']),
        archived: worktree['isArchived'] === true,
      })
    }
  }
  return agents
}

function bareSession(id: string): string {
  return id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id
}

function matchesExclusion(agent: Agent, excluded: ReadonlySet<string>): boolean {
  const keys = [agent.address, agent.orcaSessionId, agent.paneKey, agent.paneKey.split(':')[0]]
  return keys.some((key) => key !== null && key !== undefined && key !== '' && excluded.has(bareSession(key)))
}

interface Filters {
  excluded: ReadonlySet<string>
  pausedBots: ReadonlySet<string>
  seen: ReadonlySet<string>
}

function skipReason(agent: ListedAgent, filters: Filters): string | null {
  if (agent.hostId !== null && agent.hostId !== 'local') return `on remote host ${agent.hostId}`
  if (agent.archived) return 'archived workspace'
  if (matchesExclusion(agent, filters.excluded)) return "the caller's own session"
  if (agent.bot !== null && filters.pausedBots.has(agent.bot.toLowerCase())) return `bot ${agent.bot} is paused`
  if (!agent.paneKey.startsWith(STRUCTURED_PANE) || agent.address?.startsWith(SESSION_PREFIX) !== true) {
    return 'terminal agent: agent send refuses terminals; Orca reattaches its terminal and it waits for input'
  }
  return filters.seen.has(agent.address) ? 'listed twice' : null
}

export function selectAgents(psResult: JsonObject, excluded: ReadonlySet<string>, pausedBots: ReadonlySet<string>): Selection {
  const selection: Selection = { resume: [], skipped: [], notWorking: {} }
  const seen = new Set<string>()
  for (const listed of listAgents(psResult)) {
    const { hostId: _hostId, archived: _archived, ...agent } = listed
    if (agent.state === 'blocked' || agent.state === 'waiting') {
      selection.skipped.push({ ...agent, reason: `${agent.state}: needs a person` })
    } else if (agent.state === 'working') {
      const reason = skipReason(listed, { excluded, pausedBots, seen })
      if (reason !== null) selection.skipped.push({ ...agent, reason })
      else {
        seen.add(agent.address ?? '')
        selection.resume.push(agent)
      }
    } else {
      selection.notWorking[agent.state] = (selection.notWorking[agent.state] ?? 0) + 1
    }
  }
  return selection
}

export function excludedIds(opts: Options, env: Deps['env']): Set<string> {
  const ids = [...opts.excludeSessions, ...opts.excludeTerminals]
  for (const key of ['ORCA_AGENT_SESSION_ID', 'ORCA_TERMINAL_HANDLE']) {
    const value = env[key]
    if (value !== undefined && value !== '') ids.push(value)
  }
  return new Set(ids.map(bareSession))
}

export function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export interface NotifyTarget {
  chat: string
  bot: string
  origin: 'caller' | 'notify-chat'
  requestId: string
}

export interface Plan {
  version: 1
  id: string
  unit: string
  scope: string
  createdAt: string
  caller: Caller
  orcaIde: string
  options: Pick<Options, 'delay' | 'quitTimeout' | 'readyTimeout' | 'settleSeconds' | 'batchSize' | 'paceSeconds' | 'resume' | 'message' | 'notifyChat' | 'notifyBot' | 'item'>
  orca: { pid: number | null; startTime: string | null; version: string | null }
  launchEnv: Record<string, string>
  notify: NotifyTarget | null
  resume: Agent[]
  skipped: Skipped[]
  notWorking: Record<string, number>
  schedule: { batch: number; afterReadySeconds: number; sessions: string[] }[]
  paths: { dir: string; record: string; log: string; latest: string; lock: string }
}

export interface Step { at: string; step: string; ok: boolean; detail: string }

export interface Notification {
  route: 'bot send' | 'agent send' | null
  result: 'pending' | 'delivered' | 'failed'
  detail: string
}

export type RunRecord = Plan & {
  steps: Step[]
  woken: { address: string; result: string }[]
  notification: Notification | null
  outcome: 'planned' | 'running' | 'succeeded' | 'failed'
}

export function stateDir(deps: Deps): string {
  const base = deps.env['XDG_STATE_HOME'] ?? join(deps.home, '.local', 'state')
  return join(base, 'orca-restart')
}

export function runId(now: number): string {
  return new Date(now).toISOString().replaceAll(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

export function defaultOrcaIde(deps: Deps): string {
  return `/etc/profiles/per-user/${deps.username}/bin/orca-ide`
}

function orcaJson(deps: Deps, orcaIde: string, args: readonly string[], { what, timeoutMs = 60_000 }: { what: string; timeoutMs?: number }): JsonObject {
  const result = deps.run(orcaIde, [...args, '--json'], { timeoutMs })
  if (result.stdout.trim() === '') {
    throw new Error(`${what}: exit ${result.status}${result.stderr.trim() === '' ? '' : `: ${result.stderr.trim().split('\n')[0] ?? ''}`}`)
  }
  return parseJson(result.stdout, what)
}

export interface OrcaStatus { running: boolean; pid: number | null; version: string | null }

export function orcaStatus(deps: Deps, orcaIde: string): OrcaStatus {
  const result = orcaJson(deps, orcaIde, ['status'], { what: 'orca-ide status', timeoutMs: 30_000 })
  const app = isObject(result['app']) ? result['app'] : {}
  const runtime = isObject(result['runtime']) ? result['runtime'] : {}
  const pid = app['pid']
  return {
    running: app['running'] === true,
    pid: typeof pid === 'number' && Number.isInteger(pid) && pid > 1 ? pid : null,
    version: str(runtime['appVersion']),
  }
}

export function pausedBots(deps: Deps, orcaIde: string): { paused: Set<string>; warning: string | null } {
  try {
    const result = orcaJson(deps, orcaIde, ['bot', 'list'], { what: 'orca-ide bot list' })
    const bots = Array.isArray(result['bots']) ? result['bots'] : []
    const paused = new Set<string>()
    for (const bot of bots) {
      if (isObject(bot) && bot['paused'] === true) {
        const name = str(bot['name'])
        if (name !== null) paused.add(name.toLowerCase())
      }
    }
    return { paused, warning: null }
  } catch (error) {
    return { paused: new Set(), warning: `could not tell which bots are paused (${errorMessage(error)}); none skipped for it` }
  }
}

export function isOrcaProcess(exe: string | null): boolean {
  return exe !== null && /\/(?:\.orca-ide-wrapped|orca-ide|electron)$/.test(exe) && exe.includes('orca')
}

export function launchEnv(deps: Deps, guiPid: number | null): Record<string, string> {
  const gui = guiPid === null ? null : deps.proc.environ(guiPid)
  const env: Record<string, string> = {}
  for (const key of LAUNCH_ENV_KEYS) {
    const value = gui?.[key] ?? deps.env[key]
    if (value !== undefined && value !== '') env[key] = value
  }
  env['HOME'] ??= deps.home
  env['USER'] ??= deps.username
  env['XDG_RUNTIME_DIR'] ??= `/run/user/${deps.uid}`
  return env
}

type JsonFile = { state: 'missing' } | { state: 'invalid'; reason: string } | { state: 'ok'; value: unknown }

function readJsonFile(path: string): JsonFile {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { state: 'missing' }
    throw error
  }
  try {
    const value: unknown = JSON.parse(text)
    return { state: 'ok', value }
  } catch (error) {
    return { state: 'invalid', reason: errorMessage(error) }
  }
}

function lockHeld(deps: Deps, lockPath: string): string | null {
  const file = readJsonFile(lockPath)
  if (file.state !== 'ok' || !isObject(file.value)) return null
  const unit = str(file.value['unit'])
  if (unit !== null && deps.run('systemctl', ['--user', 'is-active', '--quiet', unit], { timeoutMs: 10_000 }).status === 0) {
    return `${unit} is still running`
  }
  const pid = file.value['pid']
  const startTime = str(file.value['startTime'])
  if (typeof pid === 'number' && startTime !== null && deps.proc.startTime(pid) === startTime) {
    return `orca-restart (pid ${pid}) is still planning`
  }
  return null
}

export function acquireLock(deps: Deps, lockPath: string, body: { id: string; unit: string }): void {
  const content = `${JSON.stringify({ ...body, pid: deps.pid, startTime: deps.proc.startTime(deps.pid), createdAt: new Date(deps.now()).toISOString() })}\n`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      writeFileSync(fd, content)
      closeSync(fd)
      return
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
      const holder = lockHeld(deps, lockPath)
      if (holder !== null) throw new Refusal(`another restart holds ${lockPath}: ${holder}`)
      deps.err(`orca-restart: removing stale lock ${lockPath}\n`)
      rmSync(lockPath, { force: true })
    }
  }
  throw new Refusal(`could not take ${lockPath}`)
}

export function releaseLock(lockPath: string, id: string): void {
  const file = readJsonFile(lockPath)
  if (file.state === 'ok' && isObject(file.value) && file.value['id'] === id) rmSync(lockPath, { force: true })
}

function describe(agent: Agent): string {
  const where = agent.bot === null ? agent.worktreePath : `${agent.bot}: ${agent.worktreePath}`
  return `${agent.address ?? agent.paneKey} [${agent.agentType}] ${agent.title === '' ? '' : `"${agent.title}" `}(${where})`
}

export function formatPlan(plan: Plan, mode: 'dry-run' | 'restart'): string {
  const lines: string[] = []
  const orca = plan.orca.pid === null ? 'not running' : `pid ${plan.orca.pid}${plan.orca.version === null ? '' : `, version ${plan.orca.version}`}`
  lines.push(`${mode === 'dry-run' ? 'Dry run: would restart' : 'Restarting'} Orca (${orca}) as ${plan.caller}, ${plan.options.delay}s after this command returns.`)
  if (!plan.options.resume) lines.push('Resume: off (--no-resume); no agent is woken.')
  lines.push(`Wake ${plan.resume.length} agent(s):`)
  for (const agent of plan.resume) lines.push(`  ${describe(agent)}`)
  if (plan.skipped.length > 0) {
    lines.push(`Skip ${plan.skipped.length} agent(s):`)
    for (const agent of plan.skipped) lines.push(`  ${describe(agent)}: ${agent.reason}`)
  }
  const idle = Object.entries(plan.notWorking)
    .map(([state, count]) => `${count} ${state}`)
    .join(', ')
  if (idle !== '') lines.push(`Not working, left alone: ${idle}.`)
  lines.push(
    plan.notify === null
      ? 'Report: no chat to report to; only a failure shows a desktop alert.'
      : `Report: to ${plan.notify.bot}'s chat ${plan.notify.chat} (${plan.notify.origin === 'caller' ? 'the caller' : '--notify-chat'})${plan.options.item === null ? '' : `, to verify and update item #${plan.options.item}`}.`,
  )
  if (plan.schedule.length > 0) {
    lines.push('Schedule, after the new Orca reports running:')
    for (const entry of plan.schedule) lines.push(`  batch ${entry.batch} at +${entry.afterReadySeconds}s: ${entry.sessions.join(', ')}`)
  }
  return `${lines.join('\n')}\n`
}

function schedule(resume: Agent[], options: Plan['options']): Plan['schedule'] {
  if (!options.resume) return []
  return batches(resume, options.batchSize).map((batch, index) => ({
    batch: index + 1,
    afterReadySeconds: options.settleSeconds + index * options.paceSeconds,
    sessions: batch.map((agent) => agent.address ?? agent.paneKey),
  }))
}

// Orca's direct chat route takes epoch milliseconds and 16 random bytes in hex as its request ID.
export function notifyTarget(deps: Deps, opts: Options): NotifyTarget | null {
  const caller = deps.env['ORCA_AGENT_SESSION_ID']
  const chat = opts.notifyChat ?? (caller === undefined || caller.trim() === '' ? null : bareSession(caller.trim()))
  if (chat === null) return null
  return {
    chat,
    bot: opts.notifyBot,
    origin: opts.notifyChat === null ? 'caller' : 'notify-chat',
    requestId: `${deps.now()}-${randomBytes(16).toString('hex')}`,
  }
}

export function buildPlan(deps: Deps, opts: Options, caller: Caller): Plan {
  const orcaIde = opts.orcaIde ?? defaultOrcaIde(deps)
  if (!deps.isExecutable(orcaIde)) throw new Refusal(`${orcaIde} is not an executable Orca CLI`)
  const status = orcaStatus(deps, orcaIde)
  let startTime: string | null = null
  if (status.running && status.pid !== null) {
    const exe = deps.proc.exe(status.pid)
    if (!isOrcaProcess(exe)) throw new Refusal(`Orca reports pid ${status.pid}, but it runs ${exe ?? 'an unreadable executable'}`)
    startTime = deps.proc.startTime(status.pid)
  } else if (!opts.dryRun) {
    throw new Refusal(`Orca isn't running; start it with \`${orcaIde} open\` instead`)
  }
  const ps = orcaJson(deps, orcaIde, ['worktree', 'ps'], { what: 'orca-ide worktree ps', timeoutMs: 120_000 })
  const { paused, warning } = pausedBots(deps, orcaIde)
  if (warning !== null) deps.err(`orca-restart: ${warning}\n`)
  const selection = selectAgents(ps, excludedIds(opts, deps.env), paused)
  const notify = notifyTarget(deps, opts)
  if (notify !== null) {
    const address = `${SESSION_PREFIX}${notify.chat}`
    const reported = selection.resume.filter((agent) => agent.address === address)
    selection.resume = selection.resume.filter((agent) => agent.address !== address)
    selection.skipped.push(...reported.map((agent) => ({ ...agent, reason: 'gets the restart report instead' })))
  }
  const id = runId(deps.now())
  const dir = stateDir(deps)
  const options: Plan['options'] = {
    delay: opts.delay,
    quitTimeout: opts.quitTimeout,
    readyTimeout: opts.readyTimeout,
    settleSeconds: opts.settleSeconds,
    batchSize: opts.batchSize,
    paceSeconds: opts.paceSeconds,
    resume: opts.resume,
    message: opts.message,
    notifyChat: opts.notifyChat,
    notifyBot: opts.notifyBot,
    item: opts.item,
  }
  return {
    version: 1,
    id,
    unit: `orca-restart-${id}.service`,
    scope: `app-orca-ide-restart-${id}.scope`,
    createdAt: new Date(deps.now()).toISOString(),
    caller,
    orcaIde,
    options,
    orca: { pid: status.running ? status.pid : null, startTime, version: status.version },
    launchEnv: launchEnv(deps, status.running ? status.pid : null),
    notify,
    ...selection,
    schedule: schedule(selection.resume, options),
    paths: {
      dir,
      record: join(dir, `run-${id}.json`),
      log: join(dir, `run-${id}.log`),
      latest: join(dir, 'latest.log'),
      lock: join(dir, 'restart.lock'),
    },
  }
}

function writeRecord(record: RunRecord): void {
  const tmp = `${record.paths.record}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, record.paths.record)
}

function pointLatest(plan: Plan): void {
  const tmp = `${plan.paths.latest}.tmp`
  rmSync(tmp, { force: true })
  symlinkSync(`run-${plan.id}.log`, tmp)
  renameSync(tmp, plan.paths.latest)
}

export function start(deps: Deps, opts: Options): number {
  const caller = authorize(deps)
  if (!opts.dryRun && !opts.confirmed) {
    throw new Refusal('a restart needs --confirm-owner-requested (only when Jesse asked for it), or use --dry-run')
  }
  const plan = buildPlan(deps, opts, caller)
  if (opts.dryRun) {
    deps.out(opts.json ? `${JSON.stringify({ dryRun: true, ...plan, launchEnv: Object.keys(plan.launchEnv) }, null, 2)}\n` : formatPlan(plan, 'dry-run'))
    return 0
  }
  mkdirSync(plan.paths.dir, { recursive: true, mode: 0o700 })
  acquireLock(deps, plan.paths.lock, { id: plan.id, unit: plan.unit })
  try {
    const record: RunRecord = { ...plan, steps: [], woken: [], notification: null, outcome: 'planned' }
    writeRecord(record)
    appendFileSync(plan.paths.log, formatPlan(plan, 'restart'), { mode: 0o600 })
    pointLatest(plan)
    const setenv = ['PATH', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']
      .filter((key) => (deps.env[key] ?? '') !== '')
      .map((key) => `--setenv=${key}=${deps.env[key] ?? ''}`)
    const result = deps.run(
      'systemd-run',
      [
        '--user',
        `--unit=${plan.unit}`,
        '--collect',
        '--quiet',
        '--description=Restart Orca and wake interrupted agents (orca-restart)',
        `--setenv=HOME=${deps.home}`,
        ...setenv,
        '--',
        deps.execPath,
        deps.scriptPath,
        'worker',
        '--plan',
        plan.paths.record,
      ],
      { timeoutMs: 30_000 },
    )
    if (result.status !== 0) {
      throw new Error(`systemd-run failed (exit ${result.status}): ${result.stderr.trim()}`)
    }
  } catch (error) {
    releaseLock(plan.paths.lock, plan.id)
    throw error
  }
  if (opts.json) deps.out(`${JSON.stringify({ unit: plan.unit, wake: plan.resume.length, log: plan.paths.latest, record: plan.paths.record })}\n`)
  else {
    deps.out(formatPlan(plan, 'restart'))
    deps.out(`Started ${plan.unit}: Orca quits in ${plan.options.delay}s; ${plan.options.resume ? plan.resume.length : 0} agent(s) to wake. Log: ${plan.paths.latest}\n`)
  }
  return 0
}

const DELIVERY_ATTEMPTS = 3
const DELIVERY_BACKOFF_MS = 5000
const UNKNOWN_OUTCOME = new Set(['runtime_timeout', 'runtime_unavailable', 'operation_unknown'])

export type Reply =
  | { kind: 'ok'; result: JsonObject }
  | { kind: 'refused'; code: string; message: string }
  | { kind: 'unknown'; code: string; message: string; requestId: string | null }

// Only a JSON answer from Orca says what happened; a timeout or an unreadable answer may have been delivered.
export function classifyReply(result: RunResult): Reply {
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    const message = result.stderr.trim().split('\n')[0] ?? ''
    return { kind: 'unknown', code: `exit ${result.status}`, message: message === '' ? 'no JSON answer' : message, requestId: null }
  }
  if (!isObject(parsed)) return { kind: 'unknown', code: `exit ${result.status}`, message: 'answer is not a JSON object', requestId: null }
  if (parsed['ok'] === true) {
    const value = isObject(parsed['result']) ? parsed['result'] : {}
    if (value['status'] === 'refused') return { kind: 'refused', code: str(value['code']) ?? 'refused', message: str(value['message']) ?? 'refused' }
    return { kind: 'ok', result: value }
  }
  const error = isObject(parsed['error']) ? parsed['error'] : {}
  const code = str(error['code']) ?? 'runtime_error'
  const message = (str(error['message']) ?? 'unknown error').split('\n')[0] ?? ''
  if (!UNKNOWN_OUTCOME.has(code)) return { kind: 'refused', code, message }
  const data = isObject(error['data']) ? error['data'] : {}
  return { kind: 'unknown', code, message, requestId: str(data['orchestrationRequestId']) }
}

export class Worker {
  private readonly deps: Deps
  private readonly record: RunRecord

  constructor(deps: Deps, record: RunRecord) {
    this.deps = deps
    this.record = record
  }

  info(step: string, detail: string): void {
    this.log(step, 'ok', detail)
  }

  fail(step: string, detail: string): void {
    this.log(step, 'error', detail)
  }

  log(step: string, level: 'ok' | 'error', detail: string): void {
    const ok = level === 'ok'
    const at = new Date(this.deps.now()).toISOString()
    this.record.steps.push({ at, step, ok, detail })
    const line = `${at} ${ok ? '' : 'ERROR '}${step}: ${detail}\n`
    appendFileSync(this.record.paths.log, line)
    this.deps.out(line)
    writeRecord(this.record)
  }

  private alive(pid: number, startTime: string | null): boolean {
    const now = this.deps.proc.startTime(pid)
    return now !== null && (startTime === null || now === startTime)
  }

  private async waitGone(pid: number, startTime: string | null, seconds: number): Promise<boolean> {
    const deadline = this.deps.now() + seconds * 1000
    while (this.alive(pid, startTime)) {
      if (this.deps.now() >= deadline) return false
      await this.deps.sleep(POLL_MS)
    }
    return true
  }

  async quit(): Promise<void> {
    const { orcaIde, options } = this.record
    let status: OrcaStatus
    try {
      status = orcaStatus(this.deps, orcaIde)
    } catch (error) {
      status = { running: this.record.orca.pid !== null, pid: this.record.orca.pid, version: null }
      this.info('quit', `orca-ide status failed (${errorMessage(error)}); using the planned pid ${status.pid ?? 'none'}`)
    }
    const pid = status.running ? status.pid : null
    if (pid === null) {
      this.info('quit', 'Orca is not running; nothing to quit')
      return
    }
    const exe = this.deps.proc.exe(pid)
    if (!isOrcaProcess(exe)) throw new Error(`pid ${pid} runs ${exe ?? 'an unreadable executable'}, not Orca; not signalling it`)
    const startTime = this.deps.proc.startTime(pid)
    this.info('quit', `sending SIGTERM to Orca (pid ${pid}, ${exe ?? ''})`)
    this.deps.kill(pid, 'SIGTERM')
    if (await this.waitGone(pid, startTime, options.quitTimeout)) {
      this.info('quit', `Orca exited`)
    } else {
      this.fail('quit', `Orca still running after ${options.quitTimeout}s; sending SIGKILL`)
      this.deps.kill(pid, 'SIGKILL')
      if (!(await this.waitGone(pid, startTime, 10))) throw new Error(`pid ${pid} survived SIGKILL`)
      this.info('quit', 'Orca killed')
    }
    const scopes = this.deps.run(
      'systemctl',
      ['--user', 'list-units', '--type=scope', '--state=active', '--plain', '--no-legend', 'orca-daemon-*', 'orca-terminal-host-*'],
      { timeoutMs: 10_000 },
    )
    const units = scopes.stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0] ?? '')
      .filter((unit) => unit !== '')
    this.info('quit', units.length > 0 ? `daemon scopes left running for the new Orca to reattach: ${units.join(' ')}` : 'no Orca daemon scopes running')
  }

  async relaunch(): Promise<void> {
    const { orcaIde, options, scope, launchEnv: env } = this.record
    const unit = scope.replace(/\.scope$/, '')
    this.info('relaunch', `starting ${orcaIde} open in ${scope}`)
    const result = this.deps.run(
      'systemd-run',
      ['--user', '--scope', `--unit=${unit}`, '--slice=app.slice', '--collect', '--quiet', '--', orcaIde, 'open', '--json'],
      { env, timeoutMs: 120_000 },
    )
    this.log('relaunch', result.status === 0 ? 'ok' : 'error', `orca-ide open exited ${result.status}${result.stderr.trim() === '' ? '' : `: ${result.stderr.trim().split('\n').at(-1) ?? ''}`}`)
    const deadline = this.deps.now() + options.readyTimeout * 1000
    let last: string
    for (;;) {
      try {
        const status = orcaStatus(this.deps, orcaIde)
        if (status.running) {
          this.info('ready', `Orca is running (pid ${status.pid ?? '?'}${status.version === null ? '' : `, version ${status.version}`})`)
          return
        }
        last = 'not running yet'
      } catch (error) {
        last = errorMessage(error)
      }
      if (this.deps.now() >= deadline) throw new Error(`Orca did not report running within ${options.readyTimeout}s (${last})`)
      await this.deps.sleep(2000)
    }
  }

  private workingNow(): Map<string, string> | null {
    try {
      const ps = orcaJson(this.deps, this.record.orcaIde, ['worktree', 'ps'], { what: 'orca-ide worktree ps', timeoutMs: 120_000 })
      const states = new Map<string, string>()
      for (const agent of listAgents(ps)) if (agent.address !== null) states.set(agent.address, agent.state)
      return states
    } catch (error) {
      this.fail('resume', `could not re-read agent states (${errorMessage(error)}); sending anyway, a busy chat queues it`)
      return null
    }
  }

  async resume(): Promise<void> {
    const { options, resume } = this.record
    if (!options.resume) {
      this.info('resume', 'skipped (--no-resume)')
      return
    }
    if (resume.length === 0) {
      this.info('resume', 'no interrupted agents to wake')
      return
    }
    this.info('resume', `waiting ${options.settleSeconds}s for Orca to settle`)
    await this.deps.sleep(options.settleSeconds * 1000)
    const groups = batches(resume, options.batchSize)
    for (const [index, group] of groups.entries()) {
      if (index > 0) {
        this.info('resume', `waiting ${options.paceSeconds}s before batch ${index + 1}`)
        await this.deps.sleep(options.paceSeconds * 1000)
      }
      const states = this.workingNow()
      for (const agent of group) this.wake(agent.address ?? '', index + 1, states)
    }
  }

  private wake(address: string, batch: number, states: Map<string, string> | null): void {
    if (states?.get(address) === 'working') {
      this.record.woken.push({ address, result: 'skipped: already working' })
      this.info('resume', `${address} is already working; not waking it`)
      return
    }
    const { orcaIde, options } = this.record
    const sent = this.deps.run(orcaIde, ['agent', 'send', '--id', address, '--text', options.message, '--json'], { timeoutMs: 60_000 })
    let failure: string | null = null
    try {
      parseJson(sent.stdout, 'orca-ide agent send')
      if (sent.status !== 0) failure = `exit ${sent.status}`
    } catch (error) {
      failure = errorMessage(error)
    }
    this.record.woken.push({ address, result: failure === null ? 'woken' : `failed: ${failure}` })
    this.log('resume', failure === null ? 'ok' : 'error', `${address} (batch ${batch}): ${failure ?? 'woken'}`)
  }

  summary(): string {
    const woken = this.record.woken.filter((entry) => entry.result === 'woken').length
    const failed = this.record.woken.filter((entry) => entry.result.startsWith('failed')).length
    const lastError = [...this.record.steps].reverse().find((step) => !step.ok)
    const head = this.record.outcome === 'succeeded' ? 'Orca restarted.' : `Orca restart failed: ${lastError?.detail ?? 'unknown error'}.`
    return `${head} Woke ${woken} agent(s)${failed > 0 ? `, ${failed} failed` : ''}; skipped ${this.record.skipped.length}. Log: ${this.record.paths.log}`
  }

  report(): string {
    const { id, options, notify } = this.record
    const verify =
      options.item === null
        ? 'Check that Orca is healthy and update the item this restart was for.'
        : `Check that Orca is healthy and update item #${options.item} with this outcome.`
    const resume = notify?.origin === 'caller' ? ' The restart interrupted your turn: check your current state and continue where you left off.' : ''
    return `[orca-restart] ${this.summary()} ${verify}${resume} This is orca-restart's automated report of run ${id}, not a new request from Jesse.`
  }

  private orcaCall(args: readonly string[]): { reply: Reply; detail: string } {
    const result = this.deps.run(this.record.orcaIde, [...args, '--json'], { timeoutMs: 60_000 })
    const reply = classifyReply(result)
    return { reply, detail: reply.kind === 'ok' ? 'ok' : `${reply.code}: ${reply.message}` }
  }

  private settle(notification: Notification): boolean {
    this.record.notification = notification
    this.log('notify', notification.result === 'delivered' ? 'ok' : 'error', `${notification.route ?? 'no route'}: ${notification.detail}`)
    return notification.result === 'delivered'
  }

  private async sendDirect(target: NotifyTarget, text: string): Promise<Notification | 'refused'> {
    const args = ['bot', 'send', '--bot', target.bot, '--chat', target.chat, '--text', text, '--request-id', target.requestId]
    let detail = ''
    for (let attempt = 1; attempt <= DELIVERY_ATTEMPTS; attempt++) {
      if (attempt > 1) await this.deps.sleep(DELIVERY_BACKOFF_MS * (attempt - 1))
      const { reply, detail: said } = this.orcaCall(args)
      detail = said
      if (reply.kind === 'ok') {
        const sessionId = str(reply.result['sessionId'])
        const message = str(reply.result['clientMessageId'])
        if (sessionId !== null && message !== null) {
          return { route: 'bot send', result: 'delivered', detail: `delivered to ${target.bot}'s chat ${sessionId} (message ${message}, request ${target.requestId})` }
        }
        detail = 'Orca answered without a chat receipt'
      } else if (reply.kind === 'refused') {
        this.info('notify', `bot send refused (${detail}); trying agent send`)
        return 'refused'
      }
      this.info('notify', `bot send attempt ${attempt} unconfirmed (${detail}); retrying with the same request ID`)
    }
    return { route: 'bot send', result: 'failed', detail: `unconfirmed after ${DELIVERY_ATTEMPTS} attempts with request ${target.requestId} (${detail}); not resending by another route` }
  }

  private async sendToSession(target: NotifyTarget, text: string): Promise<Notification> {
    const base = ['agent', 'send', '--id', `${SESSION_PREFIX}${target.chat}`, '--text', text]
    let replay: string | null = null
    let detail = ''
    for (let attempt = 1; attempt <= DELIVERY_ATTEMPTS; attempt++) {
      if (attempt > 1) await this.deps.sleep(DELIVERY_BACKOFF_MS * (attempt - 1))
      const { reply, detail: said } = this.orcaCall(replay === null ? base : [...base, '--retry-request', replay])
      detail = said
      if (reply.kind === 'ok') {
        const receipt = isObject(reply.result['receipt']) ? reply.result['receipt'] : {}
        const request = str(receipt['requestId'])
        return { route: 'agent send', result: 'delivered', detail: `delivered to ${SESSION_PREFIX}${target.chat}${request === null ? '' : ` (request ${request})`}` }
      }
      if (reply.kind === 'refused') return { route: 'agent send', result: 'failed', detail: `refused: ${detail}` }
      if (reply.requestId === null && replay === null) {
        return { route: 'agent send', result: 'failed', detail: `unconfirmed without a request ID to replay (${detail}); not resending` }
      }
      replay ??= reply.requestId
      this.info('notify', `agent send attempt ${attempt} unconfirmed (${detail}); replaying request ${replay ?? ''}`)
    }
    return { route: 'agent send', result: 'failed', detail: `unconfirmed after ${DELIVERY_ATTEMPTS} attempts (${detail}); not resending` }
  }

  async deliver(target: NotifyTarget): Promise<boolean> {
    if (this.record.notification !== null) {
      this.info('notify', `report already ${this.record.notification.result}; not sending again`)
      return this.record.notification.result === 'delivered'
    }
    const { paused } = pausedBots(this.deps, this.record.orcaIde)
    if (paused.has(target.bot.toLowerCase())) {
      return this.settle({ route: null, result: 'failed', detail: `bot ${target.bot} is paused; its chat ${target.chat} is not woken` })
    }
    this.record.notification = { route: null, result: 'pending', detail: `to ${target.bot}'s chat ${target.chat}` }
    writeRecord(this.record)
    const text = this.report()
    const direct = await this.sendDirect(target, text)
    return this.settle(direct === 'refused' ? await this.sendToSession(target, text) : direct)
  }

  private alert(chat: string | null, text: string): void {
    const title = this.record.outcome === 'succeeded' ? 'Orca restarted' : 'Orca restart failed'
    const args = ['assistant', 'alert', ...(chat === null ? [] : ['--chat', chat]), '--title', title, text]
    const alert = this.deps.run('tohru', args, { timeoutMs: 30_000 })
    if (alert.status === 0) this.info('notify', 'desktop alert shown')
    else this.fail('notify', `tohru assistant alert unavailable or failed (exit ${alert.status})`)
  }

  async notify(): Promise<void> {
    const target = this.record.notify
    let delivered = false
    try {
      delivered = target !== null && (await this.deliver(target))
    } catch (error) {
      this.fail('notify', `report failed: ${errorMessage(error)}`)
    }
    if (this.record.outcome !== 'succeeded' || (target !== null && !delivered)) {
      const undelivered = target !== null && !delivered ? ` The report to chat ${target.chat} was not delivered.` : ''
      this.alert(target?.chat ?? null, `${this.summary()}${undelivered}`)
    }
  }

  async run(): Promise<number> {
    this.record.outcome = 'running'
    this.info('start', `${this.record.unit} started`)
    try {
      if (this.record.options.delay > 0) {
        this.info('delay', `waiting ${this.record.options.delay}s before quitting Orca`)
        await this.deps.sleep(this.record.options.delay * 1000)
      }
      await this.quit()
      await this.relaunch()
      await this.resume()
      this.record.outcome = 'succeeded'
      this.info('done', this.summary())
    } catch (error) {
      this.record.outcome = 'failed'
      this.fail('done', errorMessage(error))
    }
    try {
      await this.notify()
    } finally {
      releaseLock(this.record.paths.lock, this.record.id)
    }
    return this.record.outcome === 'succeeded' ? 0 : 1
  }
}

export function isRunRecord(value: unknown, path: string): value is RunRecord {
  return (
    isObject(value) &&
    value['version'] === 1 &&
    isObject(value['paths']) &&
    value['paths']['record'] === path &&
    typeof value['outcome'] === 'string' &&
    typeof value['unit'] === 'string' &&
    typeof value['orcaIde'] === 'string' &&
    isObject(value['options']) &&
    isObject(value['launchEnv']) &&
    Array.isArray(value['resume']) &&
    Array.isArray(value['steps'])
  )
}

export function loadRecord(deps: Deps, planPath: string): RunRecord {
  const dir = stateDir(deps)
  if (!planPath.startsWith(`${dir}/`) || !/\/run-[0-9TZ]+\.json$/.test(planPath)) {
    throw new Refusal(`the plan must be a run record in ${dir}`)
  }
  const file = readJsonFile(planPath)
  if (file.state !== 'ok' || !isRunRecord(file.value, planPath)) throw new Refusal(`${planPath} is not an orca-restart plan`)
  const record = file.value
  if (record.outcome !== 'planned') throw new Refusal(`${planPath} already ran (${record.outcome})`)
  return record
}

export async function worker(deps: Deps, argv: readonly string[]): Promise<number> {
  if (argv[0] !== '--plan' || argv[1] === undefined || argv.length !== 2) throw new UsageError('usage: orca-restart worker --plan FILE')
  const sandbox = sandboxReason(deps)
  if (sandbox !== null) throw new Refusal(`refusing inside an agent sandbox: ${sandbox}`)
  const record = loadRecord(deps, argv[1])
  const unit = deps.proc.unit(deps.pid)
  if ((deps.env['INVOCATION_ID'] ?? '') === '' || unit !== record.unit) {
    throw new Refusal(`the worker runs only as ${record.unit}, which orca-restart starts (this is ${unit ?? 'no systemd unit'})`)
  }
  return new Worker(deps, record).run()
}

export async function main(argv: readonly string[], deps: Deps): Promise<number> {
  try {
    if (argv[0] === 'worker') return await worker(deps, argv.slice(1))
    const opts = parseArgs(argv)
    if (opts === 'help') {
      deps.out(`${USAGE}\n`)
      return 0
    }
    return start(deps, opts)
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(`orca-restart: ${error.message}\n${USAGE}\n`)
      return 2
    }
    deps.err(`orca-restart: ${errorMessage(error)}\n`)
    return 1
  }
}
