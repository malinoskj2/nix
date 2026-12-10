import { replaceProcess, requireCommands } from './processes.ts'
import { BONSAI, BONSAI_LONG, DENSE_LONG, MOE_PROFILES, QWEN4, QWEN4_LONG, QWEN4_TITLE, UNCENSORED, enabledModel, preparedBasaltPack, qwen4Basalt, preparedPack, resolveModel } from './models.ts'
import { DEEPSEEK, DEEPSEEK_CONTEXT, DEEPSEEK_FIRST_SHARD, DEEPSEEK_OUTPUT } from './deepseek.ts'
import { additionalConfiguration, checkedOpenCode, verifyOpenCodeStartupModel, withStartupModel } from './open-code.ts'
import type { ListedModel } from './open-code.ts'
import { serveOpenCode } from './interactive.ts'
import type { Entry } from './interactive.ts'
import type { Settings } from './settings.ts'

const CHAT_COMMANDS = new Set(['acp', 'mini', 'run', 'serve', 'web'])
const INFO_FLAGS = new Set(['-h', '--help', '-v', '--version'])

const MOE = [
  ['qwen3.8-flash-next-uncensored', 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_XXS-00001-of-00002.gguf', 'Flash-Next Uncensored'],
] as const

class UnbuiltPack extends Error {}

export function needsLocalModels(argv: readonly string[]): boolean {
  if (argv.some(arg => INFO_FLAGS.has(arg))) return false
  const [first] = argv
  return first === undefined || first.startsWith('-') || first.includes('/') || first === '.' || CHAT_COMMANDS.has(first)
}

export function localEntries(config: Settings): { entries: Record<string, Entry>; skipped: string[]; unbuilt: string[] } {
  const entries: Record<string, Entry> = {}
  const skipped: string[] = []
  const unbuilt: string[] = []
  const attempt = (name: string, add: () => void) => {
    try {
      add()
    } catch (error) {
      if (error instanceof UnbuiltPack) unbuilt.push(name)
      else skipped.push(name)
    }
  }
  const dense = ([alias, filename]: readonly [string, string], short: string, profile: Omit<Entry['profile'], 'title'>) =>
    attempt(short, () => {
      entries[alias] = {
        profile: { ...profile, title: short },
        model: profile.backend.mode === 'basalt' ? '' : resolveModel(config, [alias, filename]), title: `OpenCode · ${short}`, bonsai: alias === BONSAI[0], moe: false,
      }
    })

  const basalt = preparedBasaltPack(config)
  dense(QWEN4, QWEN4_TITLE, basalt === undefined ? QWEN4_LONG : qwen4Basalt(basalt))
  dense(UNCENSORED, 'Qwen3.8 27B Uncensored', DENSE_LONG)
  dense(BONSAI, 'Ternary Bonsai 2.5 27B', BONSAI_LONG)

  for (const [alias, filename, short] of MOE) {
    attempt(short, () => {
      const model = resolveModel(config, [alias, filename])
      const pack = preparedPack(config, model)
      if (!pack) throw new UnbuiltPack()
      for (const [name, profile] of Object.entries(MOE_PROFILES)) {
        const label = `${short} ${profile.title.replace(/^Flash-Next /u, '')}`
        entries[`${alias}-${name}`] = {
          profile: {
            title: label, context: profile.context, output: 4096,
            provider: 'strata',
            backend: { mode: 'moe', profile, pack, env: config.env, name: `strata-${alias}-${name}` },
          },
          model, title: `OpenCode · ${label}`, bonsai: false, moe: true,
        }
      }
    })
  }
  const deepseekTitle = 'DeepSeek V4.1 Flash IQ2_XS'
  attempt(deepseekTitle, () => {
    if (!enabledModel(config, DEEPSEEK)) return
    const model = resolveModel(config, [DEEPSEEK, DEEPSEEK_FIRST_SHARD])
    requireCommands(config.env, 'strata-dsv41', 'strata-dsv41-pack', 'strata-dsv41-server')
    entries[DEEPSEEK] = {
      profile: {
        title: deepseekTitle, context: DEEPSEEK_CONTEXT, output: DEEPSEEK_OUTPUT,
        provider: 'strata', reasoningEfforts: ['medium', 'low'], backend: { mode: 'deepseek', env: config.env },
      },
      model, title: `OpenCode · ${deepseekTitle}`, bonsai: false, moe: false,
    }
  })
  return { entries, skipped, unbuilt }
}

function interactiveTerminal(config: Settings): boolean {
  const forced = config.env['OPENCODE_LOCAL_MODELS']
  if (forced === '0' || forced === '1') return forced === '1'
  return Boolean(process.stdin.isTTY && process.stdout.isTTY)
}

function hasServer(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') return false
    if (arg === '--server' || arg.startsWith('--server=')) return true
  }
  return false
}

const SUBCOMMANDS = new Set([
  'acp', 'api', 'auth', 'debug', 'mcp', 'mini', 'models', 'plugin', 'run', 'serve', 'service', 'session',
  'stats', 'uninstall', 'update', 'upgrade', 'web',
])
const ROOT_VALUE_FLAGS = new Set(['--server', '--session', '-s', '--prompt', '-p', '--log-level', '--completions'])

// OpenCode 2's root TUI has no --model; its model comes from the config a private server reads.
export function rootModelOption(argv: readonly string[]): { argv: string[]; model: string } | undefined {
  const rest: string[] = []
  let model: string | undefined
  let positional = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') {
      rest.push(...argv.slice(index))
      break
    }
    if (!arg.startsWith('-')) {
      // Subcommands such as run and mini take their own --model.
      if (!positional && SUBCOMMANDS.has(arg)) return undefined
      positional = true
      rest.push(arg)
      continue
    }
    const equals = arg.indexOf('=')
    const option = equals === -1 ? arg : arg.slice(0, equals)
    if (ROOT_VALUE_FLAGS.has(option)) {
      rest.push(arg)
      if (equals === -1 && index + 1 < argv.length) rest.push(argv[++index])
      continue
    }
    const group = /^-([a-zA-Z]*)m$/u.exec(option)
    if (option !== '--model' && !group) {
      rest.push(arg)
      continue
    }
    const value = equals === -1 ? argv[++index] : arg.slice(equals + 1)
    if (!value) throw new Error('OpenCode --model needs a provider/model value')
    if (model !== undefined && model !== value) throw new Error('OpenCode was given two different --model values')
    model = value
    if (group?.[1]) rest.push(`-${group[1]}`)
  }
  return model === undefined ? undefined : { argv: rest, model }
}

function requireMatchingModelOption(argv: readonly string[], model: string | undefined): void {
  if (!model) return
  for (const [index, arg] of argv.entries()) {
    if (arg === '--') break
    const equals = arg.indexOf('=')
    const option = equals === -1 ? arg : arg.slice(0, equals)
    // OpenCode accepts -m at the end of a short flag group, for example -cm.
    if (option !== '--model' && !/^-[a-zA-Z]*m$/u.test(option)) continue
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value?.split('#', 1)[0] !== model) {
      throw new Error(`The explicit OpenCode model option conflicts with the Orca selection ${model}. Remove the model option or select the same model in Orca.`)
    }
  }
}

function standalone(argv: readonly string[]): string[] {
  if (argv.includes('--standalone') || hasServer(argv)) return [...argv]
  const [first, ...rest] = argv
  if (first === 'acp' || first === 'serve') return [...argv]
  return first === 'mini' || first === 'run' || first === 'web' || first === 'models'
    ? [first, '--standalone', ...rest]
    : ['--standalone', ...argv]
}

function merged(existing: string | undefined, added: { $schema: string; providers: object }): object {
  if (!existing) return added
  const parsed: unknown = JSON.parse(existing)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError('OPENCODE_CONFIG_CONTENT is not a JSON object')
  const current = parsed as { providers?: object }
  return { ...added, ...current, providers: { ...current.providers, ...added.providers } }
}

export async function runLocalModels(config: Settings, given: readonly string[]): Promise<number> {
  const opencode = config.env['QWEN_LOCAL_OPENCODE'] ?? 'opencode'
  const picked = config.env['QWEN_OPENCODE_STARTUP_MODEL']
  delete process.env['QWEN_OPENCODE_STARTUP_MODEL']
  requireMatchingModelOption(given, picked)
  const root = rootModelOption(given)
  const model = root?.model ?? picked
  const argv = root?.argv ?? given
  if (hasServer(argv)) {
    if (model) throw new Error('Select the model in OpenCode when connecting with --server')
    return replaceProcess([opencode, ...argv])
  }
  const plain = async (): Promise<never> => {
    if (!model) return replaceProcess([opencode, ...argv])
    const primary = await verifyOpenCodeStartupModel(opencode, config.env, model)
    process.env['OPENCODE_CONFIG_CONTENT'] = JSON.stringify(withStartupModel(config.env['OPENCODE_CONFIG_CONTENT'], primary, model))
    return replaceProcess([opencode, ...standalone(argv)])
  }
  const listing = argv[0] === 'models' && !argv.some(arg => INFO_FLAGS.has(arg))
  const acp = argv[0] === 'acp'
  if ((!listing && !needsLocalModels(argv))
    || config.env['OPENCODE_LOCAL_MODELS'] === '0'
    || (!listing && !acp && !interactiveTerminal(config))) return plain()

  const userPath = config.env['PATH']
  const tools = config.env['QWEN_LOCAL_TOOLS']
  const internal: Settings = { ...config, env: { ...config.env, PATH: [tools, userPath].filter(Boolean).join(':') } }
  let setup
  try {
    requireCommands(internal.env, 'llama-server', 'strata-server', 'qwen-supervise', 'llama-swap')
    const major = checkedOpenCode(internal.env, opencode)
    const found = localEntries(internal)
    if (Object.keys(found.entries).length === 0) throw new Error('no local model is ready')
    const listed: Record<string, ListedModel> = Object.fromEntries(Object.entries(found.entries).map(([alias, entry]) => [alias, entry.profile]))
    const existing = config.env['OPENCODE_CONFIG_CONTENT']
    const configure = (port: number) => merged(existing, additionalConfiguration(port, major, listed))
    configure(0)
    setup = { ...found, configure }
  } catch (error) {
    process.stderr.write(`opencode: local models unavailable: ${error instanceof Error ? error.message : String(error)}\n`)
    return plain()
  }
  if (setup.skipped.length) process.stderr.write(`opencode: local models skipped: ${setup.skipped.join(', ')}\n`)
  if (listing) {
    // OpenCode lists configured IDs without contacting the provider. No swap or models start.
    process.env['OPENCODE_CONFIG_CONTENT'] = JSON.stringify(setup.configure(0))
    process.env['QWEN_LOCAL_API_KEY'] = 'catalog-only'
    return replaceProcess([opencode, ...standalone(argv)])
  }
  const primary = model ? await verifyOpenCodeStartupModel(opencode, {
    ...config.env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(setup.configure(0)),
    QWEN_LOCAL_API_KEY: 'catalog-only',
  }, model) : undefined
  return serveOpenCode(internal, {
    entries: setup.entries,
    idleMinutes: Number(config.idleMinutes),
    logName: 'opencode-local',
    harness: standalone(argv),
    opencode,
    harnessEnv: userPath === undefined ? {} : { PATH: userPath },
    ownConfigFile: false,
    configure: (port) => {
      const content = setup.configure(port)
      return model && primary
        ? withStartupModel(JSON.stringify(content), primary, model)
        : content
    },
  })
}
