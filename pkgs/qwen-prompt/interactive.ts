import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Interrupted } from './arguments.ts'
import type { interactiveArguments, Selection } from './arguments.ts'
import { stagedModel } from './model-tiers.ts'
import { BONSAI, BONSAI_LONG, QWEN4_LONG, QWEN4_TITLE, UNCENSORED_LONG, UNCENSORED_TITLE, preparedBasaltPack, qwen4Basalt, modelEntry, resolveModel, serverBinary, serverCommand } from './models.ts'
import { checkedOpenCode, configuration, opencodeEnvironment } from './open-code.ts'
import type { ListedModel } from './open-code.ts'
import { guarded, requireCommands, send, start, stop, waitFor } from './processes.ts'
import type { Command, Workload } from './processes.ts'
import { BoundedLog, sessionLog } from './session-log.ts'
import type { Settings } from './settings.ts'
import { supervised } from './supervisor.ts'
import { freePort, startSwap, stopSwap, swapConfig, swapModel } from './swap.ts'

const LOAD_TIMEOUT = 24 * 60 * 60
const ANY_PROFILE = 'qwen'

type Arguments = Extract<ReturnType<typeof interactiveArguments>, { kind: 'run' }>
type Backend = Parameters<typeof serverCommand>[1]

export interface Profile extends ListedModel {
  backend: Backend
}

export interface Entry {
  profile: Profile
  model: string
  title: string
  bonsai: boolean
}

export interface Plan {
  entries: Record<string, Entry>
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
}

function denseProfiles(selection: Selection, pack: string | undefined): ProfileSelection {
  const bonsai = selection.variant === 'bonsai'
  const name = bonsai ? BONSAI[0] : ANY_PROFILE
  const regular = selection.variant === 'regular'
  const profiles: Record<string, Profile> = { [name]: {
    ...(pack !== undefined ? qwen4Basalt(pack) : bonsai ? BONSAI_LONG : regular ? QWEN4_LONG : UNCENSORED_LONG),
    title: bonsai ? 'Ternary Bonsai 2.5 27B, 256k' : regular ? QWEN4_TITLE : UNCENSORED_TITLE,
  } }
  return { name, profiles }
}

async function swapModels(entries: Record<string, Entry>, options: {
  key: string; directory: string; idleMinutes: number; config: Settings
}) {
  const { key, directory, idleMinutes, config } = options
  const swaps: Record<string, ReturnType<typeof swapModel>> = {}
  for (const [alias, { profile, model, title, bonsai }] of Object.entries(entries)) {
    const port = await freePort()
    const command = await serverCommand({ model, port, key, context: profile.context, directory, alias }, profile.backend, config.env)
    const server: Command = bonsai ?
      [...command, '--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0'] : command
    const paths = profile.backend.mode === 'basalt' ? { model, pack: profile.backend.pack } : { model }
    const staged = guarded(stagedModel(config, paths, supervised(config.stopSeconds, guarded(server))))
    swaps[alias] = swapModel(staged, { port, title, ttl: Math.ceil(idleMinutes * 60), unloadSeconds: config.unloadSeconds })
  }
  return swaps
}

function interactiveEntries(picked: ProfileSelection, model: string, selection: Selection): Record<string, Entry> {
  const label = selection.variant === 'bonsai' ? 'Ternary Bonsai 2.5 27B OpenCode' : `Qwen OpenCode (${selection.variant})`
  return Object.fromEntries(Object.entries(picked.profiles).map(([alias, profile]) => [alias, {
    profile, model, bonsai: selection.variant === 'bonsai', title: label,
  }]))
}

export async function runInteractive(config: Settings, args: Arguments): Promise<number> {
  const { selection, idleMinutes } = args
  const pack = selection.variant === 'regular' && !selection.llama ? preparedBasaltPack(config) : undefined
  requireCommands(config.env, 'opencode', serverBinary(selection, pack !== undefined), 'qwen-supervise', 'llama-swap')
  const [alias, filename] = modelEntry(selection)
  const model = pack === undefined ? resolveModel(config, [alias, filename]) : ''
  const major = checkedOpenCode(config.env)
  const picked = denseProfiles(selection, pack)
  return serveOpenCode(config, {
    entries: interactiveEntries(picked, model, selection),
    idleMinutes,
    logName: `qwen-opencode-${selection.variant}`,
    announce: `qwen-opencode: ${alias}`,
    harness: ['--standalone', ...args.forward],
    configure: port => configuration(port, major, picked.profiles, picked.name),
  })
}

export async function serveOpenCode(config: Settings, plan: Plan): Promise<number> {
  const { idleMinutes } = plan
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
    swap = await startSwap(swapConfig(models, { key, loadTimeout: LOAD_TIMEOUT, loadingState: true }),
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
