import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Interrupted, UsageError } from './arguments.ts'
import type { promptArguments } from './arguments.ts'
import { hasModelTiers, DENSE_BOOKING, MOE_DEFAULT, MOE_PROFILES, QWEN4_LONG, QWEN4_TITLE, modelEntry, moeBooking, qwen4Basalt, qwen4Pack, resolveModel, serverBinary, serverCommand, strataPack } from './models.ts'
import { tierCommand } from './model-tiers.ts'
import { checkedOpenCode, configuration, opencodeEnvironment } from './open-code.ts'
import { cli, deadline, guarded, hasCode, holdStrataLock, launcher, replaceProcess, requireCommands, start, stop, waitFor } from './processes.ts'
import type { Command, Workload } from './processes.ts'
import { refuseNesting } from './settings.ts'
import type { Settings } from './settings.ts'
import { freePort, loadModel, startSwap, stopSwap, swapConfig, swapModel } from './swap.ts'

type Arguments = Extract<ReturnType<typeof promptArguments>, { kind: 'run' }>

function hasPromptText(text: string): boolean {
  for (const char of text) {
    // Python's str.strip also treats the four ASCII information separators as whitespace.
    if (!/\p{White_Space}/u.test(char) && (char < '\u001c' || char > '\u001f')) return true
  }
  return false
}

function schedulerCommand(args: Arguments, stopSeconds: number, promptFile: string, llama: boolean): Command {
  const { mode, variant } = args.selection
  const suffix = mode === 'moe' ? ', moe' : ''
  const booking = mode === 'moe' ? moeBooking(MOE_PROFILES[MOE_DEFAULT]) :
    variant === 'regular' ? QWEN4_LONG.booking : DENSE_BOOKING
  return [
    'gpu-run', '--kill-after', String(stopSeconds),
    ...booking,
    '--name', `Qwen prompt (${variant}${suffix})`, '--',
    launcher, cli, 'prompt', '--model', variant, '--prompt-file', promptFile,
    '--timeout', String(args.timeout), ...(mode === 'moe' ? ['--moe'] : []), ...(llama ? ['--llama'] : []), '--allocated',
  ]
}

async function allocated(config: Settings, args: Arguments, target: { model: string; pack?: string }, prompt: Buffer): Promise<number> {
  const { model, pack } = target
  if (!config.lease) throw new Error('--allocated requires a GPU reservation')
  const major = checkedOpenCode(config.env)
  const controller = new AbortController()
  const interrupted = () => controller.abort(new Interrupted())
  process.on('SIGTERM', interrupted)
  process.on('SIGINT', interrupted)

  let directory: string | undefined
  let swap: Awaited<ReturnType<typeof startSwap>> | undefined
  let harness: Workload | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'qwen-prompt-'))
    const key = randomBytes(24).toString('hex')
    const port = await freePort()
    const serverPort = await freePort()
    const qwen4 = args.selection.mode === 'dense' && args.selection.variant === 'regular'
    const models = qwen4 ? { qwen: { ...QWEN4_LONG, title: QWEN4_TITLE } } : undefined
    const env = await opencodeEnvironment(configuration(port, major, models), { directory, key, env: config.env })
    const loadTimeout = Math.min(args.timeout, 300)
    const { signal } = controller
    const backend = args.selection.mode === 'moe'
      ? { mode: 'moe', profile: MOE_PROFILES[MOE_DEFAULT], pack: await strataPack(config, model, signal), env: config.env } as const
      : pack !== undefined ? qwen4Basalt(pack).backend : qwen4 ? QWEN4_LONG.backend : { mode: 'dense' } as const
    const context = qwen4 ? QWEN4_LONG.context : 16384
    const server = await serverCommand({ model, port: serverPort, key, context, directory, alias: 'qwen' }, backend, config.env)
    const entry = swapModel(guarded(server), { port: serverPort, title: 'Local Qwen', unloadSeconds: config.unloadSeconds })
    swap = await startSwap(swapConfig({ qwen: entry }, { key, loadTimeout, loadingState: false }),
      { directory, port, signal, settings: config })
    await loadModel(swap, loadTimeout, signal)
    signal.throwIfAborted()

    harness = start(['opencode', 'run', '--standalone', '--auto', '--model', 'local-qwen/qwen', '--format', 'json'],
      { env, stdio: ['pipe', 'inherit', 'inherit'], detached: true })
    harness.child.stdin?.on('error', error => {
      if (!hasCode(error, 'EPIPE') && !hasCode(error, 'ERR_STREAM_DESTROYED')) controller.abort(error)
    }).end(prompt)
    const timeout = deadline(args.timeout)
    try {
      return await waitFor(harness.result, AbortSignal.any([signal, timeout.signal]))
    } catch (error) {
      signal.throwIfAborted()
      if (timeout.signal.aborted) throw new Error(`OpenCode timed out after ${String(args.timeout)} seconds`, { cause: error })
      throw error
    } finally {
      timeout.close()
    }
  } finally {
    try {
      try {
        if (harness) await stop(harness, 10, true)
      } finally {
        await stopSwap(swap, config.unloadSeconds + 10)
      }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true })
      process.off('SIGTERM', interrupted)
      process.off('SIGINT', interrupted)
      controller.signal.throwIfAborted()
    }
  }
}

export async function runPrompt(config: Settings, args: Arguments, argv: readonly string[]): Promise<number> {
  const file = args.promptFile
  const prompt = await readFile(file)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prompt)
  if (!hasPromptText(text) || text.includes('\0')) {
    throw new UsageError('prompt must be nonempty UTF-8 and contain no NUL')
  }
  const { selection } = args
  const { mode } = selection
  if (!args.allocated) refuseNesting(config)
  const regular = mode === 'dense' && selection.variant === 'regular'
  const pack = regular && !selection.llama ? await qwen4Pack(config) : undefined
  requireCommands(config.env, 'opencode', serverBinary(selection, pack !== undefined), 'gpu-run', 'llama-swap')
  const llama = regular && pack === undefined
  if (pack !== undefined) {
    if (config.env['MODEL_GENERATED_PATH'] === undefined && hasModelTiers(config)) {
      return replaceProcess(tierCommand(config, { pack }, [launcher, cli, 'prompt', ...argv]))
    }
    if (args.allocated) return allocated(config, args, { model: '', pack }, prompt)
    return replaceProcess(schedulerCommand(args, config.stopSeconds, await realpath(file), false))
  }
  const forward = llama && !selection.llama ? [...argv, '--llama'] : argv
  const selected = modelEntry(selection)
  if (config.env['MODEL_LOAD_ROOT'] === undefined && hasModelTiers(config)) {
    return replaceProcess(tierCommand(config, { alias: selected[0] }, [launcher, cli, 'prompt', ...forward]))
  }
  const model = resolveModel(config, selected)
  if (args.allocated) return allocated(config, args, { model }, prompt)

  const command = schedulerCommand(args, config.stopSeconds, await realpath(file), llama)
  if (mode === 'dense') return replaceProcess(command)
  const strata = await strataPack(config, model)
  if (config.env['MODEL_GENERATED_PATH'] === undefined && hasModelTiers(config)) {
    return replaceProcess(tierCommand(config, { pack: strata }, [launcher, cli, 'prompt', ...argv]))
  }
  const reservation = await holdStrataLock(config)
  try {
    return replaceProcess(command, [reservation.fd])
  } finally {
    await reservation.close()
  }
}
