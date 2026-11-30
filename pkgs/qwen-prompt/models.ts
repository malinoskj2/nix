import { readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { Selection } from './arguments.ts'
import { deepseekCommand } from './deepseek.ts'
import { hasCode, lockFile, start, stop, waitFor, which } from './processes.ts'
import type { Command } from './processes.ts'
import type { Settings } from './settings.ts'

const DENSE = {
  regular: ['qwen3.8-27b', 'Qwen3.8-27B-Q5_K_M.gguf'],
  uncensored: ['qwen3.8-27b-uncensored', 'Qwen3.8-27B-Uncensored-Q5_K_M.gguf'],
} as const

const MOE = {
  regular: ['qwen3.8-flash-next', 'Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf'],
  uncensored: ['qwen3.8-flash-next-uncensored', 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_XXS-00001-of-00002.gguf'],
} as const

export const BONSAI = ['ternary-bonsai-2.5-27b', 'Ternary-Bonsai-2.5-27B-Q2_0.gguf'] as const
export const DENSE_BOOKING = ['--vram', '26GiB'] as const

// The 16 attention layers need 16 GiB of f16 KV at the native context size.
// Q4_0 fits alongside the Q5_K_M weights. Bonsai's smaller weights allow Q8_0.
export const DENSE_LONG = { context: 262144, output: 4096, booking: ['--vram', '27GiB'], backend: { mode: 'dense', kv: 'q4_0' } } as const
export const BONSAI_LONG = { context: 262144, output: 16384, booking: ['--vram', '20GiB'], backend: { mode: 'dense', kv: 'q8_0' } } as const

// Strata sizes resident RAM from the host, so budget it explicitly for each
// offload profile. GPU bookings add a margin to the measured RTX 5090 peaks.
export const MOE_PROFILES = {
  'flash-next-20g': { title: 'Flash-Next 20G, 256k', booking: 23, context: 262144, experts: 5200, ram: 32, conversations: 4 },
  'flash-next-16g': { title: 'Flash-Next 16G, 256k', booking: 17, context: 262144, experts: 2800, ram: 36, conversations: 1 },
  'flash-next-12g': { title: 'Flash-Next 12G, 128k', booking: 13, context: 131072, experts: 1650, ram: 36, conversations: 1 },
  'flash-next-8g': { title: 'Flash-Next 8G, 64k', booking: 9, context: 65536, experts: 160, ram: 34, conversations: 1 },
} as const
export const MOE_DEFAULT = 'flash-next-20g'

type MoeProfile = typeof MOE_PROFILES[keyof typeof MOE_PROFILES]

export function moeBooking(profile: MoeProfile): readonly [string, string] {
  return ['--vram', `${String(profile.booking)}GiB`]
}

export function modelEntry(selection: Selection): readonly [string, string] {
  if (selection.mode === 'moe') return MOE[selection.variant]
  return selection.variant === 'bonsai' ? BONSAI : DENSE[selection.variant]
}

export function serverBinary(mode: Selection['mode']): string {
  return mode === 'moe' ? 'strata-server' : 'llama-server'
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a model registry object')
  return value as Record<string, unknown>
}

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function entries(path: string): Record<string, unknown> {
  return record(record(json(path))['entries'])
}

export function enabledModel(config: Settings, alias: string): boolean {
  const entry = entries(join(config.models, 'catalog.json'))[alias]
  return entry !== undefined && record(entry)['enabled'] === true
}

function files(entry: unknown) {
  const value = record(entry)['files']
  if (!Array.isArray(value)) throw new TypeError('Expected model catalog files')
  return value.map((file: unknown) => {
    const { target, size, sha256, gitSha1 } = record(file)
    if (typeof target !== 'string' || typeof size !== 'number') throw new TypeError('Invalid model catalog file')
    return { target, size, digest: sha256 || gitSha1 || null }
  })
}

export function resolveModel(config: Settings, [alias, filename]: readonly [string, string]): string {
  const catalog = entries(join(config.models, 'catalog.json'))
  const status = entries(join(config.models, 'readiness.json'))[alias]
  const entry = catalog[alias]
  if (!entry || !status || record(status)['status'] !== 'ready') {
    throw new Error(`Local model ${alias} is not ready; no download or fallback attempted`)
  }
  const directory = join(config.models, 'by-name', alias)
  for (const file of files(entry)) {
    const path = join(directory, file.target)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size !== file.size) throw new Error(`Missing or incomplete model: ${path}`)
  }
  return join(directory, filename)
}

function strataBuild(env: NodeJS.ProcessEnv) {
  const executable = which('strata', env) ?? 'strata'
  const path = statSync(executable, { throwIfNoEntry: false }) ? realpathSync(executable) : join(process.cwd(), executable)
  return { executable, root: dirname(dirname(path)) }
}

function packSource(config: Settings, model: string) {
  const stem = basename(model).split('-00001-of-')[0]
  const entry = entries(join(config.models, 'catalog.json'))[basename(dirname(model))]
  const shards = Object.fromEntries(files(entry)
    .filter(file => file.target.startsWith(`${stem}-`) && /^\d{5}-of-\d{5}\.gguf$/u.test(file.target.slice((stem ?? '').length + 1)))
    .map(file => [file.target, file.digest]))
  return { shards, strata: basename(strataBuild(config.env).root) }
}

type PackSource = ReturnType<typeof packSource>

function packComplete(pack: string, source: PackSource): boolean {
  try {
    if (!statSync(join(pack, 'native_experts.txt')).size || !statSync(join(pack, 'experts.bin')).size) return false
    json(join(pack, 'tokenizer', 'vocab.json'))
    json(join(pack, 'tokenizer', 'tokenizer.json'))
    return isDeepStrictEqual(json(join(pack, 'source.json')), source)
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error)) return false
    throw error
  }
}

async function packCommand(config: Settings, command: Command, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted()
  const work = start(command, { env: config.env, stdio: ['inherit', 2, 2] })
  try {
    return await (signal ? waitFor(work.result, signal) : work.result)
  } finally {
    await stop(work, 10, false)
  }
}

async function buildPack(config: Settings, model: string, source: PackSource, signal?: AbortSignal): Promise<void> {
  const name = basename(model)
  const final = join(config.cache, name)
  const prefix = `.${name}.`
  for (const leftover of await readdir(config.cache)) {
    if (leftover.startsWith(prefix)) await rm(join(config.cache, leftover), { recursive: true, force: true })
  }

  const staging = await mkdtemp(join(config.cache, prefix))
  try {
    try {
      await rename(final, join(staging, 'old'))
      await rm(join(staging, 'old'), { recursive: true })
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
    }
    process.stderr.write(`Preparing Strata's pack for ${name} (once, about 43 GB) ...\n`)
    const built = join(staging, 'pack')
    const command = ['strata-pack', '--gguf', model, '--out', built, '--experts-bin'] as const
    const code = await packCommand(config, command, signal)
    if (code !== 0) throw new Error(`strata-pack exited with code ${String(code)}`)
    await writeFile(join(built, 'source.json'), JSON.stringify(source))
    if (!packComplete(built, source)) throw new Error(`Strata's pack for ${name} is incomplete`)
    await rename(built, final)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export function preparedPack(config: Settings, model: string): string | undefined {
  const shared = config.env['QWEN_SHARED_STRATA_PACKS']
  const source = packSource(config, model)
  const directories = shared ? [config.cache, shared] : [config.cache]
  return directories.map(directory => join(directory, basename(model))).find(pack => packComplete(pack, source))
}

export async function strataPack(config: Settings, model: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const source = packSource(config, model)
  const final = join(config.cache, basename(model))
  if (packComplete(final, source)) return final

  await mkdir(config.cache, { recursive: true })
  const lock = await lockFile(`${final}.lock`, { signal })
  try {
    if (!packComplete(final, source)) await buildPack(config, model, source, signal)
    return final
  } finally {
    await lock.close()
  }
}

interface Server {
  model: string
  port: number
  key: string
  context: number
  directory: string
  alias: string
}

type Backend = { mode: 'dense'; kv?: 'q4_0' | 'q8_0' }
  | { mode: 'moe'; profile: MoeProfile; pack: string; env: NodeJS.ProcessEnv; name?: string }
  | { mode: 'deepseek'; env: NodeJS.ProcessEnv }

export async function serverCommand(server: Server, backend: Backend): Promise<Command> {
  const { model, port, key, context, directory, alias } = server
  const listen = ['--host', '127.0.0.1', '--port', String(port)]
  if (backend.mode === 'dense') {
    const keyFile = join(directory, `${alias}.key`)
    await writeFile(keyFile, `${key}\n`, { flag: 'wx', mode: 0o600 })
    return ['llama-server', '--model', model, '--alias', alias, ...listen, '--api-key-file', keyFile, '--ctx-size', String(context),
      '--parallel', '1', '--threads', '4', '--n-gpu-layers', '99', '--jinja',
      ...(backend.kv ? ['--flash-attn', 'on', '--cache-type-k', backend.kv, '--cache-type-v', backend.kv] : [])]
  }

  if (backend.mode === 'deepseek') return deepseekCommand(server, backend.env)
  const { profile, pack } = backend
  const { executable, root } = strataBuild(backend.env)
  const share = join(root, 'share', 'strata', 'terminal')
  const name = backend.name ?? 'strata'
  const path = join(directory, `${name}.json`)
  const ple = join(dirname(model), basename(model).replaceAll('-00001-of-', '-00002-of-'))
  await writeFile(path, JSON.stringify({
    arch: 'qwen4exp',
    exe: executable,
    cwd: share,
    model_name: 'qwen',
    api_key: key,
    tokenizer: join(pack, 'tokenizer'),
    log: join(directory, `${name}-engine.log`),
    args: [
      '--pack', pack, '--native', model, '--ple-gguf', ple, '--expert-profile', join(share, 'data', 'expert-profile.bin'),
      '--expert-cache', String(profile.experts), '--prefill', 'auto', '--spec', '4', '--spec-min-p', '0.5',
      '--mtp', join(dirname(model), 'mtp', 'rt'), '--max-context', String(context), '--kv', 'int8',
      '--resident-experts', '--resident-budget-gib', String(profile.ram), '--conversation-cache-mib',
      String(profile.conversations * 1024), '--ple-io', 'direct',
    ],
  }), { flag: 'wx', mode: 0o600 })
  return ['strata-server', '--engine', 'strata', '--config', path, ...listen, '--offline']
}
