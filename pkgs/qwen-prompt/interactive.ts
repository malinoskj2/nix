import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Interrupted } from './arguments.ts'
import type { interactiveArguments, Selection } from './arguments.ts'
import { scheduledModel } from './model-tiers.ts'
import { BONSAI, BONSAI_LONG, DENSE_LONG, MOE_DEFAULT, MOE_PROFILES, QWEN4_LONG, QWEN4_TITLE, preparedBasaltPack, qwen4Basalt, modelEntry, moeBooking, resolveModel, serverBinary, serverCommand, strataPack } from './models.ts'
import { checkedOpenCode, configuration, opencodeEnvironment } from './open-code.ts'
import type { ListedModel } from './open-code.ts'
import { guarded, requireCommands, send, start, stop, waitFor } from './processes.ts'
import type { Command, Workload } from './processes.ts'
import { BoundedLog, sessionLog } from './session-log.ts'
import { refuseNesting } from './settings.ts'
import type { Settings } from './settings.ts'
import { freePort, startSwap, stopSwap, swapConfig, swapModel } from './swap.ts'
import type { Selector } from './swap.ts'

const LOAD_TIMEOUT = 24 * 60 * 60
const ANY_PROFILE = 'qwen'

type Arguments = Extract<ReturnType<typeof interactiveArguments>, { kind: 'run' }>
type Backend = Parameters<typeof serverCommand>[1]

export interface Profile extends ListedModel {
  booking: readonly string[]
  backend: Backend
}

export interface Entry {
  profile: Profile
  model: string
  title: string
  bonsai: boolean
  moe: boolean
}

export interface Plan {
  entries: Record<string, Entry>
  selectors?: Record<string, Selector> | undefined
  idleMinutes: number
  logName: string
  announce?: string
  opencode?: string
  harnessEnv?: NodeJS.ProcessEnv
  ownConfigFile?: boolean
  harness: string[]
  configure: (port: number) => object
}

interface ProfileSelection {
  name: string
  profiles: Record<string, Profile>
  selectors?: Record<string, Selector>
}

function denseProfiles(selection: Selection, pack: string | undefined): ProfileSelection {
  const bonsai = selection.variant === 'bonsai'
  const name = bonsai ? BONSAI[0] : ANY_PROFILE
  const regular = selection.variant === 'regular'
  const profiles: Record<string, Profile> = { [name]: {
    ...(pack !== undefined ? qwen4Basalt(pack) : bonsai ? BONSAI_LONG : regular ? QWEN4_LONG : DENSE_LONG),
    title: bonsai ? 'Ternary Bonsai 2.5 27B, 256k' : regular ? QWEN4_TITLE : 'Local Qwen',
  } }
  return { name, profiles }
}

async function moeProfiles(config: Settings, model: string): Promise<ProfileSelection> {
  const pack = await strataPack(config, model)
  const profiles: Record<string, Profile> = Object.fromEntries(Object.entries(MOE_PROFILES).map(([name, profile]) =>
    [name, {
      title: profile.title,
      context: profile.context,
      output: 4096,
      booking: moeBooking(profile),
      backend: { mode: 'moe', profile, pack, env: config.env, name: `strata-${name}` },
    } satisfies Profile]))
  const selectors: Record<string, Selector> = { [ANY_PROFILE]: {
    strategy: 'warm', targets: [MOE_DEFAULT, ...Object.keys(profiles).filter(name => name !== MOE_DEFAULT)],
    name: 'Flash-Next, loaded profile',
  } }
  return { name: MOE_DEFAULT, profiles, selectors }
}

function listedModels(profiles: Record<string, Profile>, selectors?: Record<string, Selector>): Record<string, ListedModel> {
  const any = selectors?.[ANY_PROFILE]
  if (!any) return profiles
  const models = Object.values(profiles)
  return { ...profiles, [ANY_PROFILE]: {
    title: any.name, context: Math.min(...models.map(model => model.context)), output: Math.min(...models.map(model => model.output)),
  } }
}

async function swapModels(entries: Record<string, Entry>, options: {
  key: string; directory: string; idleMinutes: number; config: Settings
}) {
  const { key, directory, idleMinutes, config } = options
  const swaps: Record<string, ReturnType<typeof swapModel>> = {}
  for (const [alias, { profile, model, title, bonsai, moe }] of Object.entries(entries)) {
    const port = await freePort()
    const command = await serverCommand({ model, port, key, context: profile.context, directory, alias }, profile.backend, config.env)
    const server: Command = bonsai ?
      [...command, '--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0'] : command
    const paths = (profile.backend.mode === 'moe' || profile.backend.mode === 'basalt') ? { model, pack: profile.backend.pack } : { model }
    const scheduled = guarded(scheduledModel(config, paths, [
      'gpu-run', '--kill-after', String(config.stopSeconds), ...profile.booking, '--name', title, '--', ...guarded(server),
    ]), { lock: moe })
    swaps[alias] = swapModel(scheduled, { port, title, ttl: Math.ceil(idleMinutes * 60), unloadSeconds: config.unloadSeconds })
  }
  return swaps
}

function interactiveEntries(picked: ProfileSelection, model: string, selection: Selection): Record<string, Entry> {
  const label = selection.variant === 'bonsai' ? 'Ternary Bonsai 2.5 27B OpenCode' :
    `Qwen OpenCode (${selection.variant}${selection.mode === 'moe' ? ', moe' : ''})`
  return Object.fromEntries(Object.entries(picked.profiles).map(([alias, profile]) => [alias, {
    profile, model, bonsai: selection.variant === 'bonsai', moe: selection.mode === 'moe',
    title: selection.mode === 'moe' ? `${label}, ${profile.title}` : label,
  }]))
}

export async function runInteractive(config: Settings, args: Arguments): Promise<number> {
  const { selection, idleMinutes } = args
  refuseNesting(config)
  const pack = selection.variant === 'regular' && !selection.llama ? preparedBasaltPack(config) : undefined
  requireCommands(config.env, 'opencode', serverBinary(selection, pack !== undefined), 'gpu-run', 'llama-swap')
  const [alias, filename] = modelEntry(selection)
  const model = pack === undefined ? resolveModel(config, [alias, filename]) : ''
  const major = checkedOpenCode(config.env)
  const picked = selection.mode === 'moe' ? await moeProfiles(config, model) : denseProfiles(selection, pack)
  const { selectors } = picked
  const suffix = selection.mode === 'moe' ? '-moe' : ''
  return serveOpenCode(config, {
    entries: interactiveEntries(picked, model, selection),
    selectors,
    idleMinutes,
    logName: `qwen-opencode-${selection.variant}${suffix}`,
    announce: `qwen-opencode: ${alias}`,
    harness: ['--standalone', ...args.forward],
    configure: port => configuration(port, major, listedModels(picked.profiles, selectors), picked.name),
  })
}

export async function serveOpenCode(config: Settings, plan: Plan): Promise<number> {
  const { idleMinutes, selectors } = plan
  const controller = new AbortController()
  let harness: Workload | undefined
  const interrupted = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return
    if (harness && !harness.exited()) send(harness, signal, false)
    controller.abort(new Interrupted())
  }
  // OpenCode stays in the terminal's foreground group and handles Ctrl-C.
  const ignore = () => undefined
  process.on('SIGTERM', interrupted)
  process.on('SIGHUP', interrupted)
  process.on('SIGINT', ignore)

  let session: ReturnType<typeof sessionLog> | undefined
  let directory: string | undefined
  let swap: Awaited<ReturnType<typeof startSwap>> | undefined
  let log: BoundedLog | undefined
  try {
    session = sessionLog(config.state, plan.logName)
    if (plan.announce) {
      process.stderr.write(`${plan.announce} loads on demand and unloads after ${  String(idleMinutes)
         } min idle; log: ${session.path}\n`)
    }
    log = new BoundedLog(session.path)
    directory = await mkdtemp(join(tmpdir(), 'qwen-opencode-'))
    const key = randomBytes(24).toString('hex')
    const models = await swapModels(plan.entries, { key, directory, idleMinutes, config })
    const port = await freePort()
    const { signal } = controller
    swap = await startSwap(swapConfig(models, { key, loadTimeout: LOAD_TIMEOUT, loadingState: true, selectors }),
      { directory, port, signal, settings: config, follow: log.follow.bind(log) })
    const env = {
      ...await opencodeEnvironment(plan.configure(port), { directory, key, env: config.env }, { file: plan.ownConfigFile ?? true }),
      ...plan.harnessEnv,
    }
    signal.throwIfAborted()
    harness = start(guarded([plan.opencode ?? 'opencode', ...plan.harness], { ownChild: true }), { env, stdio: 'inherit' })
    return await waitFor(harness.result, signal)
  } finally {
    try {
      await stopSwap(swap, config.unloadSeconds + 10)
    } finally {
      try {
        if (harness) await stop(harness, 10, false)
        await log?.close()
      } finally {
        session?.close()
        if (directory) await rm(directory, { recursive: true, force: true })
        process.off('SIGTERM', interrupted)
        process.off('SIGHUP', interrupted)
        process.off('SIGINT', ignore)
        controller.signal.throwIfAborted()
      }
    }
  }
}
