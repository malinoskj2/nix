import { inspect } from 'node:util'

export class UsageError extends Error {}
export class Interrupted extends Error {}

const RUN_USAGE = 'usage: run.py [-h] [--model {regular,uncensored}] --prompt-file PROMPT_FILE\n              [--project PROJECT] [--timeout TIMEOUT] [--moe] [--llama]'
const CHAT_USAGE = 'usage: opencode.py [--llama | --bonsai | --uncensored [--moe]] [--idle-minutes N] [opencode args...]'

const RUN_HELP = `${RUN_USAGE}\n\n` +
  `One scheduled, foreground OpenCode task with a private Basalt, llama.cpp or\nStrata server behind llama-swap.\n\n` +
  `options:\n  -h, --help            show this help message and exit\n` +
  `  --model {regular,uncensored}\n                        regular selects Qwen 4 35B-A3B on Basalt (default)\n  --prompt-file PROMPT_FILE\n` +
  `  --project PROJECT     Ignored legacy option\n  --timeout TIMEOUT     Execution limit in seconds\n` +
  `  --moe                 Run Qwen3.8-Flash-Next Uncensored through Strata\n` +
  `                        with --model uncensored, in qwen-opencode's default profile\n` +
  `  --llama               Run Qwen 4 on llama.cpp instead of Basalt`

const CHAT_HELP = `${CHAT_USAGE}\n\n` +
  `Interactive OpenCode on local models, loading on demand and unloading when\n` +
  `idle. llama-swap serves OpenCode. It starts a model's server under its own\n` +
  `gpu-run when a request needs it, switches profiles by stopping one before\n` +
  `starting the next, and stops the server, and so releases the reservation,\n` +
  `after the idle time.\n\n` +
  `The default model is Qwen 4 35B-A3B on Basalt, or on llama.cpp until Basalt's\n` +
  `pack is prepared.\n\n` +
  `options:\n  -h, --help            show this help message and exit\n` +
  `  --llama               Serve Qwen 4 through llama.cpp instead of Basalt\n` +
  `  --uncensored          Use Qwen3.8 27B Uncensored, or uncensored Flash-Next with --moe\n` +
  `  --bonsai              Serve Ternary Bonsai 2.5 27B at 256k through llama.cpp\n` +
  `  --moe                 Serve Qwen3.8-Flash-Next Uncensored through Strata, with\n` +
  `                        experts the GPU doesn't hold in system RAM. Requires\n` +
  `                        --uncensored. OpenCode's model list picks a\n` +
  `                        VRAM profile: 20G at 256k (the default), 16G at 256k,\n` +
  `                        12G at 128k or 8G at 64k; picking another one reloads\n` +
  `                        Strata\n` +
  `  --idle-minutes IDLE_MINUTES\n` +
  `                        Unload the model and release the GPU after this long\n` +
  `                        without requests (default 5)`

export type Variant = 'regular' | 'uncensored'
type PromptSelection = { mode: 'dense'; variant: Variant; llama?: true } | { mode: 'moe'; variant: 'uncensored' }
export type Selection = PromptSelection | { mode: 'dense'; variant: 'bonsai' }
export type Launcher = 'prompt' | 'interactive'

export function usage(kind: Launcher, error: UsageError): string {
  return `${kind === 'prompt' ? `${RUN_USAGE}\nrun.py` : `${CHAT_USAGE}\nopencode.py`  }: error: ${error.message}`
}

export function help(kind: Launcher): string {
  return kind === 'prompt' ? RUN_HELP : CHAT_HELP
}

type Option = 'flag' | 'text' | ((raw: string) => string)
type OptionTable = Record<string, Option>

function numeric(raw: string): number {
  return Number(raw.replaceAll('_', ''))
}

function validateModel(model: string): Variant {
  if (model !== 'regular' && model !== 'uncensored') {
    throw new UsageError(`argument --model: invalid choice: ${inspect(model)} (choose from 'regular', 'uncensored')`)
  }
  return model
}

function asciiDecimal(digit: string): string {
  const code = digit.codePointAt(0)
  if (code === undefined) throw new TypeError('Expected a decimal digit')
  let first = code
  while (/\p{Decimal_Number}/u.test(String.fromCodePoint(first - 1))) first--
  // Adjacent Unicode decimal sets each contain ten ordered digits.
  return String((code - first) % 10)
}

function normalizeTimeout(raw: string): string {
  const normalized = raw.replaceAll(/^\p{White_Space}+|\p{White_Space}+$/gu, '').replaceAll(/\p{Decimal_Number}/gu, asciiDecimal)
  if (!/^[+-]?\d(?:_?\d)*$/u.test(normalized) || !Number.isFinite(numeric(normalized))) {
    throw new UsageError(`argument --timeout: invalid int value: ${inspect(raw)}`)
  }
  return normalized
}

function validateFloat(raw: string): string {
  if (!/^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?$/iu.test(raw.trim()) ||
    !Number.isFinite(numeric(raw))) {
    throw new UsageError(`argument --idle-minutes: invalid float value: ${inspect(raw)}`)
  }
  return raw
}

const runOptions = {
  help: 'flag',
  model: validateModel,
  'prompt-file': 'text',
  project: 'text',
  timeout: normalizeTimeout,
  moe: 'flag',
  llama: 'flag',
  allocated: 'flag',
} satisfies OptionTable

const chatOptions = {
  help: 'flag',
  bonsai: 'flag',
  uncensored: 'flag',
  moe: 'flag',
  llama: 'flag',
  'idle-minutes': validateFloat,
} satisfies OptionTable

function matchingOptions(flag: string, options: OptionTable, abbreviate: boolean): string[] {
  if (flag.startsWith('-h')) return ['help']
  if (!flag.startsWith('--')) return []
  const name = flag.slice(2)
  if (Object.hasOwn(options, name)) return [name]
  return abbreviate ? Object.keys(options).filter(option => option.startsWith(name)) : []
}

function optionName(flag: string, options: OptionTable, abbreviate: boolean): string | undefined {
  const matches = matchingOptions(flag, options, abbreviate)
  if (matches.length <= 1) return matches[0]
  throw new UsageError(`ambiguous option: ${flag} could match ${  matches.map(value => `--${value}`).join(', ')}`)
}

function separateValue(value: string | undefined, options: OptionTable, abbreviate: boolean): string | undefined {
  if (value === undefined) return undefined
  if (!value.startsWith('-') || value === '-' || /^-(?:\p{Nd}+|\p{Nd}*\.\p{Nd}+)$/u.test(value)) return value
  // argparse treats an unrecognized option-shaped token with a literal space as a value.
  const [flag = value] = value.split('=', 1)
  return value.includes(' ') && matchingOptions(flag, options, abbreviate).length === 0 ? value : undefined
}

function optionValue(option: string, action: Exclude<Option, 'flag'>, raw: string | undefined): string {
  if (raw === undefined) throw new UsageError(`argument --${option}: expected one argument`)
  return typeof action === 'function' ? action(raw) : raw
}

function checkFlag(name: string, inline: string | undefined): void {
  if (inline === undefined) return
  const label = name === 'help' ? '-h/--help' : `--${name}`
  throw new UsageError(`argument ${label}: ignored explicit argument ${inspect(inline)}`)
}

// argparse validates recognized options in order and handles help before checking required arguments or extras.
function parse(args: readonly string[], options: OptionTable, abbreviate: boolean): Help | {
  kind: 'parsed'; values: Map<string, string>; extras: string[]
} {
  const values = new Map<string, string>()
  const extras: string[] = []
  const tokens = args.entries()
  for (const [index, arg] of tokens) {
    if (arg === '--') {
      extras.push(...args.slice(index))
      break
    }
    const [flag = arg, inline] = arg.split(/=(.*)/su, 2)
    const name = optionName(flag, options, abbreviate)
    const action = name === undefined ? undefined : options[name]
    if (name === undefined || action === undefined) {
      extras.push(arg)
      continue
    }
    if (action === 'flag') {
      checkFlag(name, inline)
      if (name === 'help') return { kind: 'help' }
      values.set(name, '')
      continue
    }
    values.set(name, optionValue(name, action, inline ?? separateValue(args[index + 1], options, abbreviate)))
    if (inline === undefined) tokens.next()
  }
  return { kind: 'parsed', values, extras }
}

interface Help { kind: 'help' }

interface PromptArguments {
  kind: 'run'
  selection: PromptSelection
  promptFile: string
  timeout: number
  allocated: boolean
}

export function promptArguments(argv: readonly string[]): Help | PromptArguments {
  const parsed = parse(argv, runOptions, true)
  if (parsed.kind === 'help') return parsed
  const { values, extras } = parsed
  const model = values.get('model') ?? 'regular'
  const promptFile = values.get('prompt-file')
  if (promptFile === undefined) {
    throw new UsageError('the following arguments are required: --prompt-file')
  }
  if (extras.length) throw new UsageError(`unrecognized arguments: ${extras.join(' ')}`)
  const timeout = values.has('timeout') ? numeric(values.get('timeout') ?? '') : 1800
  if (timeout <= 0) throw new UsageError('--timeout must be positive')
  const variant = validateModel(model)
  const moe = values.has('moe')
  if (moe && variant !== 'uncensored') throw new UsageError('--moe requires --model uncensored')
  const llama = values.has('llama')
  if (llama && variant !== 'regular') throw new UsageError('--llama requires --model regular')
  const selection: PromptSelection = moe ? { mode: 'moe', variant: 'uncensored' } :
    llama ? { mode: 'dense', variant, llama } : { mode: 'dense', variant }
  return { kind: 'run', selection, promptFile, timeout, allocated: values.has('allocated') }
}

function interactivePrefix(argv: readonly string[]): number {
  let own = 0
  for (; own < argv.length; own++) {
    const arg = argv[own]
    if (arg === '--strata') {
      throw new UsageError('--strata is gone: use --uncensored --moe for Qwen3.8-Flash-Next through Strata')
    }
    if (arg === '--idle-minutes') own++
    else if (!arg?.startsWith('--idle-minutes=') && !['--uncensored', '--bonsai', '--moe', '--llama', '-h', '--help'].includes(arg ?? '')) break
  }
  return own
}

interface InteractiveArguments {
  kind: 'run'
  selection: Selection
  idleMinutes: number
  forward: string[]
}

export function interactiveArguments(argv: readonly string[], defaultIdle: string): Help | InteractiveArguments {
  const own = interactivePrefix(argv)
  const parsed = parse(argv.slice(0, own), chatOptions, false)
  if (parsed.kind === 'help') return parsed
  const { values, extras } = parsed
  if (extras.length) throw new UsageError(`unrecognized arguments: ${extras.join(' ')}`)
  const raw = values.get('idle-minutes') ?? defaultIdle
  validateFloat(raw)
  const idleMinutes = numeric(raw)
  if (idleMinutes <= 0) throw new UsageError('--idle-minutes must be positive')
  if (values.has('bonsai') && (values.has('moe') || values.has('uncensored'))) {
    throw new UsageError('--bonsai cannot be combined with --moe or --uncensored')
  }
  const moe = values.has('moe')
  const uncensored = values.has('uncensored')
  if (moe && !uncensored) throw new UsageError('--moe requires --uncensored')
  const llama = values.has('llama')
  if (llama && (moe || uncensored || values.has('bonsai'))) throw new UsageError('--llama selects Qwen 4 and takes no other model')
  const selection: Selection = moe ? { mode: 'moe', variant: 'uncensored' } : llama ? { mode: 'dense', variant: 'regular', llama } :
    { mode: 'dense', variant: values.has('bonsai') ? 'bonsai' : uncensored ? 'uncensored' : 'regular' }
  return { kind: 'run', selection, idleMinutes, forward: argv.slice(own) }
}
