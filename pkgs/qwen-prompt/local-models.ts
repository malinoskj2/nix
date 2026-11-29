import { replaceProcess, requireCommands } from './processes.ts'
import { BONSAI, DENSE_BOOKING, MOE_PROFILES, moeBooking, preparedPack, resolveModel } from './models.ts'
import { additionalConfiguration, checkedOpenCode } from './open-code.ts'
import type { ListedModel } from './open-code.ts'
import { serveOpenCode } from './interactive.ts'
import type { Entry } from './interactive.ts'
import { refuseNesting } from './settings.ts'
import type { Settings } from './settings.ts'

const CONTEXT = 65536
const CHAT_COMMANDS = new Set(['run', 'serve', 'web'])
const INFO_FLAGS = new Set(['-h', '--help', '-v', '--version'])

const DENSE = [
  ['qwen3.8-27b', 'Qwen3.8-27B-Q5_K_M.gguf', 'Qwen3.8 27B'],
  ['qwen3.8-27b-uncensored', 'Qwen3.8-27B-Uncensored-Q5_K_M.gguf', 'Qwen3.8 27B Uncensored'],
] as const

const MOE = [
  ['qwen3.8-flash-next', 'Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf', 'Flash-Next'],
  ['qwen3.8-flash-next-uncensored', 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_XXS-00001-of-00002.gguf', 'Flash-Next Uncensored'],
] as const

export function needsLocalModels(argv: readonly string[]): boolean {
  if (argv.some(arg => INFO_FLAGS.has(arg))) return false
  const [first] = argv
  return first === undefined || first.startsWith('-') || first.includes('/') || first === '.' || CHAT_COMMANDS.has(first)
}

export function localEntries(config: Settings): { entries: Record<string, Entry>; skipped: string[] } {
  const entries: Record<string, Entry> = {}
  const skipped: string[] = []
  const attempt = (name: string, add: () => void) => {
    try {
      add()
    } catch (error) {
      skipped.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const dense = (alias: string, filename: string, short: string, title: string, booking: readonly string[], output: number) =>
    attempt(short, () => {
      entries[alias] = {
        profile: { title: short, context: CONTEXT, output, booking, backend: { mode: 'dense' } },
        model: resolveModel(config, [alias, filename]), title, bonsai: alias === BONSAI[0], moe: false,
      }
    })

  for (const [alias, filename, short] of DENSE) dense(alias, filename, short, `OpenCode · ${short}`, DENSE_BOOKING, 4096)
  dense(BONSAI[0], BONSAI[1], 'Ternary Bonsai 2.5 27B', 'OpenCode · Ternary Bonsai 2.5 27B', ['--vram', '15GiB'], 16384)

  for (const [alias, filename, short] of MOE) {
    attempt(short, () => {
      const model = resolveModel(config, [alias, filename])
      const pack = preparedPack(config, model)
      if (!pack) throw new Error(`no Strata pack yet; run qwen-opencode --moe${alias.endsWith('uncensored') ? ' --uncensored' : ''} once to build it`)
      for (const [name, profile] of Object.entries(MOE_PROFILES)) {
        const label = `${short} ${profile.title.replace(/^Flash-Next /u, '')}`
        entries[`${alias}-${name}`] = {
          profile: {
            title: label, context: profile.context, output: 4096, booking: moeBooking(profile),
            backend: { mode: 'moe', profile, pack, env: config.env, name: `strata-${alias}-${name}` },
          },
          model, title: `OpenCode · ${label}`, bonsai: false, moe: true,
        }
      }
    })
  }
  return { entries, skipped }
}

function passthrough(argv: readonly string[]): never {
  return replaceProcess(['opencode', ...argv])
}

export async function runLocalModels(config: Settings, argv: readonly string[]): Promise<number> {
  if (!needsLocalModels(argv) || config.lease) return passthrough(argv)
  let setup
  try {
    requireCommands(config.env, 'opencode', 'llama-server', 'strata-server', 'gpu-run', 'llama-swap')
    refuseNesting(config)
    const major = checkedOpenCode(config.env)
    const { entries, skipped } = localEntries(config)
    if (Object.keys(entries).length === 0) throw new Error(`no local model is ready (${skipped.join('; ')})`)
    setup = { major, entries, skipped }
  } catch (error) {
    process.stderr.write(`opencode: local models unavailable: ${error instanceof Error ? error.message : String(error)}\n`)
    return passthrough(argv)
  }
  const { major, entries, skipped } = setup
  for (const note of skipped) process.stderr.write(`opencode: local model skipped, ${note}\n`)
  const listed: Record<string, ListedModel> = Object.fromEntries(Object.entries(entries).map(([alias, entry]) => [alias, entry.profile]))
  return serveOpenCode(config, {
    entries,
    idleMinutes: Number(config.idleMinutes),
    logName: 'opencode-local',
    announce: 'opencode: local models',
    harness: [...argv],
    configure: port => additionalConfiguration(port, major, listed),
  })
}
