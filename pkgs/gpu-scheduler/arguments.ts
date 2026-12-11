import { DECODE_MAX_SESSIONS } from './admission.ts'

export type Command = [string, ...string[]]
type Action = 'run' | 'game' | 'decode' | 'encode' | 'status' | 'serve-telemetry'
type Kind = 'flag' | 'text' | 'list' | 'float' | 'integer' | 'size'
type Option = readonly [name: string, kind: Kind, help?: string]

const nameOption: Option = ['--name', 'text', 'Human-readable workload name']
const reservationOptions: readonly Option[] = [
  ['--exclusive', 'flag'],
  nameOption,
  ['--timeout', 'float', 'Finite queue deadline in seconds, including admission; zero tries once without waiting for a lock'],
  ['--kill-after', 'float', 'Finite grace period in seconds before SIGKILL; zero escalates immediately after the stop signal'],
  ['--model', 'list', 'Local model alias the command loads; asks the host to copy it to an SSD while queued (repeatable)'],
  ['--background', 'flag', "Return at once; an Orca worker's idle turn counts as waiting and Orca mails it the result"],
  ['--wake-on-grant', 'flag', 'With --background, also mail when granted'],
  ['--log', 'text', "With --background, where the command's output goes"],
  ['--orca-dispatch', 'text', "With --background, the worker's Dispatch ID (default: detected)"],
  ['--orca-from', 'text'],
  ['--daemon-ready-fd', 'integer'],
]
const options: Record<Action, readonly Option[]> = {
  run: [
    ['--exclusive', 'flag'],
    ['--vram', 'size', 'Peak VRAM including weights, inference caches and working memory'],
    ...reservationOptions.slice(1),
  ],
  game: reservationOptions,
  decode: [
    nameOption,
    ['--sessions', 'integer', `Concurrent decoders, at most ${DECODE_MAX_SESSIONS}`],
    ['--timeout', 'float', 'Finite queue deadline in seconds before exiting 75 (default 120); zero tries once without waiting for a lock'],
  ],
  encode: [
    nameOption,
    ['--timeout', 'float', 'Finite queue deadline in seconds before exiting 75 (default 5); zero tries once without waiting for a lock'],
  ],
  status: [['--json', 'flag']],
  'serve-telemetry': [],
}

export class UsageError extends Error {}

export function memorySize(value: string): number {
  const match = /^(\d+)(?:\.(\d+))?(MiB|GiB)$/iu.exec(value)
  if (!match) throw new UsageError('Use a positive size such as 4096MiB or 4GiB')
  const [, whole = '0', fraction = '', unit] = match
  const mib = unit?.toLowerCase() === 'gib' ? 1024n : 1n
  const denominator = 10n ** BigInt(fraction.length)
  const fractionalMiB = (BigInt(fraction) * mib + denominator - 1n) / denominator
  const amount = BigInt(whole) * mib + fractionalMiB
  if (amount <= 0n) throw new UsageError('VRAM must be positive')
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new UsageError('VRAM must fit in a safe integer number of MiB')
  return Number(amount)
}

interface Work {
  command: Command
  label: string
  timeout: number | undefined
}

export interface Reservation extends Work {
  action: 'run' | 'game'
  exclusive: boolean
  vram: number | null
  killAfter: number | undefined
  background: boolean
  wakeOnGrant: boolean
  log: string | undefined
  orcaDispatch: string | undefined
  orcaFrom: string | undefined
  daemonReadyFd: number | undefined
  models: readonly string[]
  optionTokens: readonly string[]
}

export interface Decode extends Work {
  action: 'decode'
  sessions: number
}

// Only the game stream's own encoder runs under this lease; the operand is its JSON settings.
export interface Encode {
  action: 'encode'
  label: string
  timeout: number
  settings: string
}

type Args = Reservation | Decode | Encode | { action: 'status', json: boolean } | { action: 'serve-telemetry' }
type Parsed = { args: Args } | { help: string }
const programs: Record<Action, string> = {
  run: 'gpu-run',
  game: 'gpu-game',
  decode: 'gpu-decode',
  encode: 'gpu-encode',
  status: 'gpu-status',
  'serve-telemetry': 'gpu-scheduler-telemetry',
}
const usage = 'usage: gpu-scheduler [-h] {run,game,status,decode,encode,serve-telemetry} ...'
const shortNegative = /^-(?:\d+|\d*\.\d+)$/u

function isAction(value: string): value is Action {
  return Object.hasOwn(options, value)
}

export function commandProgram(action: string | undefined): string {
  return action && isAction(action) ? programs[action] : 'gpu-scheduler'
}

function joinCommand(command: Command): string {
  return command.map(word => /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\"'\"'")}'`).join(' ')
}

function help(action?: Action): string {
  const helpOption = '  -h, --help  show this help message and exit\n'
  if (!action) {
    return `${usage}\n\nCooperative, single-GPU admission control shared by host and containers.\n\n` +
      `positional arguments:\n  {run,game,status,decode,encode,serve-telemetry}\n\noptions:\n${helpOption}`
  }
  const visible = options[action].filter(([, kind, description]) => kind === 'flag' || description)
  const flags = visible.map(([name, kind]) => kind === 'flag' ? name : `${name} ${name.slice(2).toUpperCase().replaceAll('-', '_')}`)
  const hasCommand = action === 'run' || action === 'game' || action === 'decode' || action === 'encode'
  const mode = action === 'run' ? ' (--exclusive | --vram VRAM)' : ''
  const optionUsage = flags.slice(action === 'run' ? 2 : 0).map(flag => ` [${flag}]`).join('')
  const optionHelp = visible.map(([, , description], index) =>
    `  ${flags[index]}${description ? `  ${description}` : ''}\n`).join('')
  const positionalHelp = action === 'encode' ? "positional arguments:\n  settings    game-stream's encoder settings (JSON)\n\n"
    : hasCommand ? 'positional arguments:\n  command\n\n' : ''
  return `usage: ${programs[action]} [-h]${mode}${optionUsage}${hasCommand ? ' ...' : ''}\n\n${positionalHelp}options:\n${helpOption}${optionHelp}`
}

export function commandUsage(action: string | undefined): string {
  return help(action && isAction(action) ? action : undefined).split('\n', 1)[0] ?? usage
}

function numeric(value: string, kind: Kind): number {
  const normalized = value.trim().toLowerCase()
  const number = Number(normalized)
  if (kind === 'integer' && /^[+-]?\d+$/u.test(normalized) && Number.isSafeInteger(number)) return number
  if (kind === 'float') {
    const negativeUnderflow = Object.is(number, -0) && /[1-9]/u.test(normalized.split('e', 1)[0] ?? '')
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/u.test(normalized) &&
      Number.isFinite(number * 1000) && number >= 0 && !negativeUnderflow) return number
    throw new UsageError(`duration must be a finite nonnegative number of seconds: '${value}'`)
  }
  throw new UsageError(`invalid ${kind === 'integer' ? 'int' : 'float'} value: '${value}'`)
}

function findOption(token: string, choices: readonly Option[]): Option {
  const exact = choices.find(([name]) => name === token)
  if (exact) return exact
  const matches = choices.filter(([name]) => name.startsWith(token))
  const first = matches[0]
  if (matches.length === 1 && first) return first
  if (matches.length > 1) {
    throw new UsageError(`ambiguous option: ${token} could match ${matches.map(([name]) => name).join(', ')}`)
  }
  throw new UsageError(`unrecognized arguments: ${token}`)
}

function isHelp(token: string): boolean {
  return token === '-h' || (token.length > 2 && '--help'.startsWith(token))
}

function looksLikeOption(value: string): boolean {
  return value.length > 1 && value.startsWith('-') && !shortNegative.test(value)
}

function readValue(name: string, token: string, split: number, next: string | undefined): string {
  if (split >= 0) return token.slice(split + 1)
  if (next === undefined || looksLikeOption(next)) {
    throw new UsageError(`argument ${name}: expected one argument`)
  }
  return next
}

function readOption(token: string, next: string | undefined, action: Action) {
  const split = token.indexOf('=')
  const [name, kind] = findOption(split < 0 ? token : token.slice(0, split), options[action])
  if (kind === 'flag') {
    if (split >= 0) throw new UsageError(`argument ${name}: ignored explicit argument '${token.slice(split + 1)}'`)
    return { name, kind, advance: 1 }
  }
  return { name, kind, value: readValue(name, token, split, next), advance: split < 0 ? 2 : 1 }
}

function readOptions(action: Action, rest: string[]) {
  const strings = new Map<string, string>()
  const lists = new Map<string, string[]>()
  const numbers = new Map<string, number>()
  const flags = new Set<string>()
  const optionTokens: string[] = []
  let offset = 0
  while (offset < rest.length) {
    const token = rest[offset] ?? ''
    if (token === '--' || !looksLikeOption(token)) break
    if (isHelp(token)) return { help: help(action) }
    const { name, kind, value, advance } = readOption(token, rest[offset + 1], action)
    offset += advance
    if (kind === 'flag') {
      optionTokens.push(name)
      flags.add(name)
      continue
    }
    optionTokens.push(`${name}=${value}`)
    if (kind === 'text') strings.set(name, value)
    else if (kind === 'list') lists.set(name, [...lists.get(name) ?? [], value])
    else numbers.set(name, kind === 'size' ? memorySize(value) : numeric(value, kind))
  }

  return { strings, lists, numbers, flags, optionTokens, remaining: rest.slice(offset) }
}

function workload(remaining: string[], name: string | undefined, timeout: number | undefined): Work {
  const [program, ...operands] = remaining[0] === '--' ? remaining.slice(1) : remaining
  if (program === undefined) throw new Error('Supply a foreground command after --')
  const command: Command = [program, ...operands]
  return { command, label: name || Array.from(joinCommand(command)).slice(0, 160).join(''), timeout }
}

function modelAliases(values: readonly string[]): string[] {
  const aliases = values.flatMap(value => value.split(',')).filter(alias => alias !== '')
  for (const alias of aliases) {
    if (!/^[A-Za-z0-9][\w.-]*$/u.test(alias)) throw new UsageError(`argument --model: invalid model alias '${alias}'`)
  }
  return [...new Set(aliases)]
}

export function parseArguments(argv: readonly string[]): Parsed {
  const [action, ...rest] = argv
  if (action && isHelp(action)) return { help: help() }
  if (!action) throw new UsageError('the following arguments are required: action')
  if (!isAction(action)) throw new UsageError(`argument action: invalid choice: '${action}'`)

  const tokens = readOptions(action, rest)
  if (tokens.help !== undefined) return { help: tokens.help }
  const { strings, lists, numbers, flags, optionTokens, remaining } = tokens
  if (action === 'status' || action === 'serve-telemetry') {
    if (remaining.length) throw new UsageError(`unrecognized arguments: ${remaining.join(' ')}`)
    return { args: action === 'status' ? { action, json: flags.has('--json') } : { action } }
  }

  if (action === 'encode') {
    const operands = remaining[0] === '--' ? remaining.slice(1) : remaining
    const [settings] = operands
    if (operands.length !== 1 || settings === undefined) throw new UsageError("supply the encoder's settings as one argument")
    return { args: { action, label: `game stream encoder${strings.get('--name') ? ` (${strings.get('--name')})` : ''}`, timeout: numbers.get('--timeout') ?? 5, settings } }
  }
  const vram = numbers.get('--vram') ?? null
  const exclusive = action === 'game' || flags.has('--exclusive')
  if (action === 'run' && (exclusive === (vram !== null))) {
    throw new UsageError(exclusive ? 'argument --vram: not allowed with argument --exclusive' : 'one of the arguments --exclusive --vram is required')
  }
  const work = workload(remaining, strings.get('--name'), numbers.get('--timeout'))
  if (action === 'decode') {
    return { args: { ...work, action, timeout: work.timeout ?? 120, sessions: numbers.get('--sessions') ?? 1 } }
  }
  return {
    args: {
      ...work, action, exclusive, vram, optionTokens,
      killAfter: numbers.get('--kill-after'), daemonReadyFd: numbers.get('--daemon-ready-fd'),
      background: flags.has('--background'), wakeOnGrant: flags.has('--wake-on-grant'),
      models: modelAliases(lists.get('--model') ?? []),
      log: strings.get('--log'), orcaDispatch: strings.get('--orca-dispatch'), orcaFrom: strings.get('--orca-from'),
    },
  }
}
