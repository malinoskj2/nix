import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { cli, guarded, launcher, replaceProcess, requireCommands, start, which } from './processes.ts'
import type { Command } from './processes.ts'
import type { Settings } from './settings.ts'

export const DEEPSEEK = 'deepseek-v4.1-flash-gguf-iq2xs'
const stem = 'DeepSeek-V4.1-Flash-1017-GSQ-RCO-IQ2_XS'
const shards = [1, 2, 3, 4, 5].map(index => `${stem}-0000${String(index)}-of-00006.gguf`)
export const DEEPSEEK_FIRST_SHARD = `${stem}-00001-of-00006.gguf`
const engram = 'DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf'
const engramMeta = 'DeepSeek-V4.1-Flash-1017-UD-Q8_K_XL-00001-of-00009.gguf'
// OpenCode's default prompts exceed 18k and its auto-compaction reserves at least 16k.
export const DEEPSEEK_CONTEXT = 65536
export const DEEPSEEK_OUTPUT = 1024

export async function deepseekCommand(
  { model, directory, port, key }: { model: string; directory: string; port: number; key: string },
  env: NodeJS.ProcessEnv,
): Promise<Command> {
  const executable = which('strata-dsv41', env)
  if (!executable) throw new Error('strata-dsv41 is unavailable')
  const pack = join(directory, 'deepseek-pack')
  const path = join(directory, 'deepseek.json')
  await writeFile(path, JSON.stringify({
    arch: 'deepseek41',
    exe: executable,
    model_name: DEEPSEEK,
    api_key: key,
    tokenizer: join(pack, 'tokenizer'),
    args: [
      '--pack', pack, '--serve', '--max-context', String(DEEPSEEK_CONTEXT), '--gpus', '0', '--reserve-mib', '4096',
      '--ssd-cache', '16', '--dspark', 'off', '--vision', 'off', '--expert-profile', 'none', '--parallel', '1',
    ],
  }), { flag: 'wx', mode: 0o600 })
  return [launcher, cli, 'deepseek', dirname(model), path, String(port)]
}

export async function runDeepSeek(config: Settings, argv: readonly string[]): Promise<never> {
  if (!config.lease) throw new Error('The DeepSeek server requires a GPU reservation')
  const [model, path, port] = argv
  if (!model || !path || !port) throw new Error('Missing DeepSeek server arguments')
  requireCommands(config.env, 'strata-dsv41-pack', 'strata-dsv41-server')
  const pack = join(dirname(path), 'deepseek-pack')
  const packer = start(guarded([
    'strata-dsv41-pack', '--model', model, '--out', pack, '--shards', ...shards,
    '--engram', join(model, engram), '--engram-meta', join(model, engramMeta),
  ], { ownChild: true }), { env: config.env, stdio: 'inherit' })
  const code = await packer.result
  if (code !== 0) throw new Error(`strata-dsv41-pack exited with code ${String(code)}`)
  delete process.env['STRATA_API_KEY']
  return replaceProcess([
    'strata-dsv41-server', '--engine', 'strata', '--config', path, '--host', '127.0.0.1',
    '--port', port, '--offline',
  ])
}
