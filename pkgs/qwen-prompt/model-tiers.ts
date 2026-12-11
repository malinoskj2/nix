import { basename, dirname, join } from 'node:path'

import { DEEPSEEK } from './deepseek.ts'
import { BASALT_PACK, QWEN4, QWEN4_MMPROJ, hasModelTiers, resolveModel } from './models.ts'
import { cli, launcher, replaceProcess } from './processes.ts'
import type { Command } from './processes.ts'
import type { Settings } from './settings.ts'
import { SUPERVISOR } from './supervisor.ts'

export function tierCommand(config: Settings, selection: { alias?: string; pack?: string }, command: Command): Command {
  const { alias, pack } = selection
  return ['local-models', 'run', '--root', config.models,
    ...(alias === undefined ? [] : [alias]),
    ...(pack === undefined ? [] : ['--generated', pack]),
    '--', ...command]
}

export function stagedModel(config: Settings, paths: { model: string; pack?: string }, command: Command): Command {
  const { model, pack } = paths
  if (!hasModelTiers(config)) return command
  const alias = model !== '' && config.env['MODEL_LOAD_ROOT'] === undefined ? basename(dirname(model)) : undefined
  if (alias === undefined && pack === undefined) return command
  return tierCommand(config, {
    ...(alias === undefined ? {} : { alias }),
    ...(pack === undefined ? {} : { pack }),
  }, [launcher, cli, 'model-server', model, pack ?? '', ...command])
}

export function modelServer(config: Settings, [model, pack, program, ...args]: readonly string[]): never {
  if (model === undefined || pack === undefined || program !== SUPERVISOR) {
    throw new Error('Expected a supervised model server command')
  }
  if (model === '' && pack !== '' && args.includes('basalt-server')) {
    const leased = config.env['MODEL_GENERATED_PATH']
    if (!leased) throw new Error('Expected a leased Basalt pack')
    return replaceProcess([program, ...args.map(arg => arg === join(pack, BASALT_PACK) ? join(leased, BASALT_PACK) : arg)])
  }
  if (!config.env['MODEL_LOAD_ROOT']) throw new Error('Expected a leased model directory')
  const alias = basename(dirname(model))
  const selected = resolveModel(config, [alias, basename(model)])
  if (alias === DEEPSEEK) {
    return replaceProcess([program, ...args.map(arg => arg === dirname(model) ? dirname(selected) : arg)])
  }
  if (args.some(arg => basename(arg) === 'llama-server' || basename(arg) === 'basalt-server')) {
    const paths = new Map([[model, selected]])
    if (alias === QWEN4[0]) paths.set(join(dirname(model), QWEN4_MMPROJ), join(dirname(selected), QWEN4_MMPROJ))
    return replaceProcess([program, ...args.map(arg => paths.get(arg) ?? arg)])
  }
  throw new Error('Expected a llama.cpp or Basalt model server')
}
