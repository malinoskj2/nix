import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { DEEPSEEK } from './deepseek.ts'
import { BASALT_PACK, QWEN4, QWEN4_MMPROJ, hasModelTiers, resolveModel, strataPack } from './models.ts'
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

export async function modelServer(config: Settings, [model, pack, program, ...args]: readonly string[]): Promise<never> {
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
  if (args.some(arg => basename(arg) === 'llama-server')) {
    const paths = new Map([[model, selected]])
    if (alias === QWEN4[0]) paths.set(join(dirname(model), QWEN4_MMPROJ), join(dirname(selected), QWEN4_MMPROJ))
    return replaceProcess([program, ...args.map(arg => paths.get(arg) ?? arg)])
  }

  const server = args.indexOf('strata-server')
  const configIndex = args.indexOf('--config', server) + 1
  const file = args[configIndex]
  if (server < 0 || configIndex === 0 || file === undefined) throw new Error('No Strata server configuration')
  const source = dirname(model)
  const destination = dirname(selected)
  const active = `${file}.active`
  const content = await readFile(file, 'utf8')
  // The configuration was generated for this session. Replace model paths,
  // leaving the pack, executable and session output paths intact.
  const quoted = (path: string): string => JSON.stringify(path).slice(0, -1)
  if (pack === '' || config.env['MODEL_GENERATED_PATH'] === undefined) throw new Error('No leased Strata pack')
  const selectedPack = await strataPack(config, selected)
  await writeFile(active, content
    .replaceAll(quoted(`${source}/`), quoted(`${destination}/`))
    .replaceAll(quoted(pack), quoted(selectedPack)))
  args[configIndex] = active
  return replaceProcess([program, ...args])
}
