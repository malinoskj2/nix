import { ArgumentError, ArgumentParser, ArgumentTypeError, SUPPRESS } from 'argparse'
import { z } from 'zod'

const argumentsSchema = z.object({
  manifest_path: z.string().nullable(),
  message_format: z.enum(['human', 'json']),
  verbose: z.boolean(),
  offline: z.boolean(),
  package: z.array(z.string()),
  no_clippy: z.boolean(),
  no_dylint: z.boolean(),
  print_flags: z.boolean(),
  paths: z.boolean(),
  cargo_args: z.array(z.string()),
})

export type Arguments = z.infer<typeof argumentsSchema>

export class ArgumentExit extends Error {
  readonly status: number

  constructor(status: number, message = '') {
    super(message)
    this.status = status
  }
}

class Parser extends ArgumentParser {
  override format_help(): string {
    return super.format_help()
      .replace('\noptional arguments:\n', '\noptions:\n')
      .replace('--package PACKAGE, -p PACKAGE', '--package, -p PACKAGE')
  }

  override exit(status = 0, message?: string): never {
    throw new ArgumentExit(status, message)
  }

  override error(error: string | Error): never {
    const message = typeof error === 'string' ? error : error.message
    process.stderr.write(this.format_usage())
    return this.exit(2, `rust-lints: error: ${message}\n`)
  }
}

function quoteValue(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  const escapes = new Map([['\n', '\\n'], ['\r', '\\r'], ['\t', '\\t'], ['\\', '\\\\'], [quote, `\\${quote}`]])
  return quote + Array.from(value, character => {
    const escaped = escapes.get(character)
    if (escaped !== undefined) return escaped
    if (character === ' ' || !/[\p{C}\p{Z}]/u.test(character)) return character
    const point = character.codePointAt(0) ?? 0
    const hex = point.toString(16)
    if (point <= 0xff) return `\\x${hex.padStart(2, '0')}`
    if (point <= 0xffff) return `\\u${hex.padStart(4, '0')}`
    return `\\U${hex.padStart(8, '0')}`
  }).join('') + quote
}

function messageFormat(value: string): string {
  if (value === 'human' || value === 'json') return value
  throw new ArgumentTypeError(`invalid choice: ${quoteValue(value)} (choose from 'human', 'json')`)
}

const shortSwitches = new Map([['v', '--verbose'], ['h', '--help']])
const longOptions = [
  '--help', '--manifest-path', '--message-format', '--json', '--verbose', '--offline', '--package',
  '--no-clippy', '--no-dylint', '--print-flags', '--paths',
]
const valueOptions = new Set(['--manifest-path', '--message-format', '--package'])
const deferredOption = '--\0rust-lints-ambiguous'

function shortCluster(arg: string, handlers: {
  explicit: (option: string, value: string) => string
  unknown: (value: string) => string
}): string[] {
  const consumed: string[] = []
  for (let index = 1; index < arg.length; index++) {
    const alias = arg.charAt(index)
    const option = shortSwitches.get(alias)
    if (option === undefined) {
      const rest = arg.slice(index)
      if (alias === 'p' && !rest.startsWith('p=')) return [arg]
      consumed.push(alias === 'p' ? `-${rest}` : handlers.unknown(`-${rest}`))
      return consumed
    }
    const next = arg[index + 1]
    if (next === '=' || next === '-') {
      // argparse commits short actions only after it has checked the whole cluster.
      return [handlers.explicit(option, arg.slice(index + (next === '=' ? 2 : 1)))]
    }
    consumed.push(`-${alias}`)
  }
  return [arg]
}

function prepareArguments(argv: string[]) {
  const args: string[] = []
  const explicitValues: string[] = []
  const unknownOptions = new Map<string, string>()
  const ambiguities: string[] = []
  const unknown = (value: string) => {
    // The tail is always an extra option, even if it looks like a negative number.
    const token = `--\0rust-lints-cluster-${unknownOptions.size}`
    unknownOptions.set(token, value)
    return token
  }
  // Use a distinct token for each rejected value because argparse's formatter truncates long strings.
  const explicit = (option: string, value: string) => {
    const id = explicitValues.push(value) - 1
    return `${option}=rust-lints-explicit-value-${id}`
  }
  function longArgument(arg: string): string {
    const equals = arg.indexOf('=')
    const option = equals === -1 ? arg : arg.slice(0, equals)
    const matches = longOptions.includes(option) ? [option] : longOptions.filter(name => name.startsWith(option))
    if (matches.length > 1) {
      // Python reports ambiguity when it reaches the option, so an earlier help flag still wins.
      const id = ambiguities.push(`ambiguous option: ${arg} could match ${matches.join(', ')}`) - 1
      return `${deferredOption}=${id}`
    }
    const [match] = matches
    return equals !== -1 && match !== undefined && !valueOptions.has(match)
      ? explicit(match, arg.slice(equals + 1))
      : arg
  }

  for (const [index, arg] of argv.entries()) {
    if (arg === '--') {
      return { args: args.concat(argv.slice(index)), explicitValues, unknownOptions, ambiguities }
    }
    if (arg.startsWith('--')) {
      args.push(longArgument(arg))
    } else if (arg.length > 2 && arg.startsWith('-') && shortSwitches.has(arg.charAt(1))) {
      for (const token of shortCluster(arg, { explicit, unknown })) args.push(token)
    } else {
      args.push(arg)
    }
  }
  return { args, explicitValues, unknownOptions, ambiguities }
}

function formatArgumentError(message: string, explicitValues: string[]): string {
  return message.replace(/^(argument [^:\n]+: ignored explicit argument )'rust-lints-explicit-value-(\d+)'$/,
    (whole: string, prefix: string, id: string) => {
      const value = explicitValues[Number(id)]
      return value === undefined ? whole : prefix + quoteValue(value)
    })
}

export function parseArguments(argv: string[]): Arguments {
  const { args, explicitValues, unknownOptions, ambiguities } = prepareArguments(argv)
  const parser = new Parser({
    prog: 'rust-lints',
    exit_on_error: false,
    description: "Run Jesse's Rust lint set (Clippy levels, clippy.toml and Dylint) on a Cargo project without modifying it.",
    epilog: 'Exit status: 0 clean, 1 findings, 2 the project failed to build or a tool failed.',
  })
  parser.add_argument('--manifest-path', { default: null, help: 'Cargo.toml of the package or workspace' })
  parser.add_argument('--message-format', {
    type: messageFormat,
    choices: ['human', 'json'],
    default: 'human',
    help: 'human-readable report (default) or one JSON document on stdout',
  })
  parser.add_argument('--json', { action: 'store_const', const: 'json', dest: 'message_format' })
  parser.add_argument('--verbose', '-v', { action: 'store_true', help: 'print each rendered diagnostic' })
  parser.add_argument('--offline', { action: 'store_true', help: 'pass --offline to Cargo' })
  parser.add_argument('--package', '-p', {
    action: 'append',
    default: [],
    help: 'lint only this workspace member (repeatable)',
  })
  parser.add_argument('--no-clippy', { action: 'store_true', help: 'skip the Clippy pass' })
  parser.add_argument('--no-dylint', { action: 'store_true', help: 'skip the Dylint pass' })
  parser.add_argument('--print-flags', { action: 'store_true', help: 'print the merged lint flags and exit' })
  parser.add_argument('--paths', {
    action: 'store_true',
    help: 'print where the lint levels, clippy.toml and Dylint sources live',
  })
  parser.add_argument('cargo_args', { nargs: '*', help: 'extra arguments for both Cargo passes, after --' })
  parser.add_argument(deferredOption, {
    help: SUPPRESS,
    type: (id: string) => parser.error(ambiguities[Number(id)] ?? 'ambiguous option'),
  })
  try {
    const result = z.tuple([argumentsSchema, z.array(z.string())]).parse(parser.parse_known_args(args))
    const [parsed, extras] = result
    if (extras.length) {
      const unknown = extras.map(arg => unknownOptions.get(arg) ?? arg)
      parser.error(`unrecognized arguments: ${unknown.join(' ')}`)
    }
    return parsed
  } catch (error) {
    if (!(error instanceof ArgumentError)) throw error
    return parser.error(formatArgumentError(error.message, explicitValues))
  }
}
