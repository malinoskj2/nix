import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { Selection } from './arguments.ts'
import { deepseekCommand } from './deepseek.ts'
import { hasCode, lockFile, start, stop, waitFor, which } from './processes.ts'
import type { Command } from './processes.ts'
import type { Settings } from './settings.ts'

export const QWEN4 = ['qwen4-35b-a3b', 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'] as const
export const QWEN4_TITLE = 'Qwen 4 35B-A3B'
export const QWEN4_MMPROJ = 'mmproj-BF16.gguf'
export const UNCENSORED = ['qwen3.8-27b-uncensored', 'Qwen3.8-27B-Uncensored-Q5_K_M.gguf'] as const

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
export const QWEN4_LONG = {
  context: 262144, output: 4096, reasoningEfforts: ['high', 'xhigh', 'low'],
  booking: ['--exclusive'], backend: { mode: 'qwen4' },
} as const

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
  if (selection.variant === 'bonsai') return BONSAI
  return selection.variant === 'regular' ? QWEN4 : UNCENSORED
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
  const selected = config.env['MODEL_LOAD_ROOT']
  if (selected === undefined && hasModelTiers(config)) {
    probe(config, [alias])
    // The server command is rewritten to the leased paths immediately before loading.
    return join(config.models, 'by-name', alias, filename)
  }
  const status = selected === undefined ? entries(join(config.models, 'readiness.json'))[alias] : undefined
  const entry = catalog[alias]
  const directory = join(selected ?? join(config.models, 'by-name'), alias)
  if (!entry || (selected === undefined && (!status || record(status)['status'] !== 'ready'))) {
    throw new Error(`Local model ${alias} is not ready; no download or fallback attempted`)
  }
  for (const file of files(entry)) {
    const path = join(directory, file.target)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size !== file.size) throw new Error(`Missing or incomplete model: ${path}`)
  }
  return join(directory, filename)
}

export function hasModelTiers(config: Settings): boolean {
  return record(json(join(config.models, 'catalog.json')))['cacheTiers'] !== undefined
}

function probe(config: Settings, args: readonly string[]): string {
  return execFileSync('local-models', ['probe', '--root', config.models, ...args], {
    env: config.env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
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

interface PackDestination {
  readonly final: string
  readonly legacy: string
  readonly media?: string
}

function packDestination(config: Settings, model: string, source: PackSource): PackDestination {
  const legacy = join(config.cache, basename(model))
  const catalog = record(json(join(config.models, 'catalog.json')))
  if (catalog['cacheTiers'] === undefined) return { final: legacy, legacy }
  const stores = record(catalog['stores'])
  const mediaName = catalog['defaultStore']
  const media = typeof mediaName === 'string' ? stores[mediaName] : undefined
  if (typeof media !== 'string') throw new TypeError('Invalid media store')
  const alias = basename(dirname(model))
  const key = createHash('sha256').update(JSON.stringify(source)).digest('hex')
  return {
    final: join(media, 'generated', 'strata', alias, key),
    legacy,
    media,
  }
}

function existingPack(config: Settings, paths: PackDestination, source: PackSource): boolean {
  if (paths.media === undefined) return packComplete(paths.final, source)
  try {
    return packComplete(probe(config, ['--generated', paths.final]), source)
  } catch (error) {
    // An unavailable pack is a normal discovery result. Propagate unexpected errors.
    if (error instanceof Error && ('status' in error || 'code' in error)) return false
    throw error
  }
}

interface PackBuild {
  readonly model: string
  readonly paths: PackDestination
  readonly source: PackSource
  readonly signal?: AbortSignal | undefined
}

async function populatePack(config: Settings, { model, source, signal }: Omit<PackBuild, 'paths'>, path: string): Promise<void> {
  process.stderr.write(`Preparing Strata's pack for ${basename(model)} (once, about 43 GB) ...\n`)
  const code = await packCommand(config, ['strata-pack', '--gguf', model, '--out', path, '--experts-bin'], signal)
  if (code !== 0) throw new Error(`strata-pack exited with code ${String(code)}`)
  await writeFile(join(path, 'source.json'), JSON.stringify(source))
}

async function publishMediaPack(config: Settings, { paths, source, signal, model }: PackBuild): Promise<void> {
  if (config.env['LOCAL_MODELS_READ_ONLY'] === '1')
    throw new Error('Prepare the Strata pack on the host before using it in the sandbox')
  const publish = async (input: string): Promise<void> => {
    const code = await packCommand(config, ['local-models', 'publish-pack', '--root', config.models, input, paths.final], signal)
    if (code !== 0 && !existingPack(config, paths, source))
      throw new Error(`Strata pack publication exited with code ${String(code)}`)
  }
  if (packComplete(paths.legacy, source)) return publish(paths.legacy)
  const checked = await packCommand(config, ['local-models', 'publish-pack', '--root', config.models, '--dry-run', paths.final], signal)
  if (checked !== 0) throw new Error('Media is unavailable for Strata pack publication')
  const staging = await mkdtemp(join(config.cache, '.media-pack-'))
  try {
    const built = join(staging, 'pack')
    await populatePack(config, { source, signal, model }, built)
    if (!packComplete(built, source)) throw new Error(`Strata's pack for ${basename(model)} is incomplete`)
    await publish(built)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function buildPack(config: Settings, options: PackBuild): Promise<void> {
  const { model, paths, source } = options
  const { final, media } = paths
  if (media !== undefined) return publishMediaPack(config, options)
  const name = basename(model)
  const directory = dirname(final)
  await mkdir(directory, { recursive: true })
  const prefix = `.${basename(final)}.`
  for (const leftover of await readdir(directory)) {
    if (leftover.startsWith(prefix)) await rm(join(directory, leftover), { recursive: true, force: true })
  }

  const staging = await mkdtemp(join(directory, prefix))
  try {
    const built = join(staging, 'pack')
    await populatePack(config, options, built)
    if (!packComplete(built, source)) throw new Error(`Strata's pack for ${name} is incomplete`)
    try {
      await rename(final, join(staging, 'old'))
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
    }
    await rename(built, final)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export function preparedPack(config: Settings, model: string): string | undefined {
  const source = packSource(config, model)
  const paths = packDestination(config, model, source)
  if (paths.media !== undefined) return existingPack(config, paths, source) ? paths.final : undefined
  if (packComplete(paths.legacy, source)) return paths.legacy

  const shared = config.env['QWEN_SHARED_STRATA_PACKS']
  if (shared === undefined || shared === '') return undefined
  const pack = join(shared, basename(model))
  return packComplete(pack, source) ? pack : undefined
}

export async function strataPack(config: Settings, model: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const source = packSource(config, model)
  const selected = config.env['MODEL_GENERATED_PATH']
  if (selected !== undefined) {
    if (!packComplete(selected, source)) throw new Error(`Incomplete leased Strata pack at ${selected}`)
    return selected
  }
  const paths = packDestination(config, model, source)
  if (existingPack(config, paths, source)) return paths.final

  await mkdir(config.cache, { recursive: true })
  const lock = await lockFile(`${paths.legacy}.lock`, { signal })
  try {
    if (!existingPack(config, paths, source)) await buildPack(config, { model, paths, source, signal })
    return paths.final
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
  | { mode: 'qwen4' }
  | { mode: 'moe'; profile: MoeProfile; pack: string; env: NodeJS.ProcessEnv; name?: string }
  | { mode: 'deepseek'; env: NodeJS.ProcessEnv }

export async function serverCommand(server: Server, backend: Backend, env: NodeJS.ProcessEnv = process.env): Promise<Command> {
  const { model, port, key, context, directory, alias } = server
  const listen = ['--host', '127.0.0.1', '--port', String(port)]
  if (backend.mode === 'dense' || backend.mode === 'qwen4') {
    const keyFile = join(directory, `${alias}.key`)
    await writeFile(keyFile, `${key}\n`, { flag: 'wx', mode: 0o600 })
    const kv = backend.mode === 'qwen4' ? 'q4_0' : backend.kv
    const executable = backend.mode === 'qwen4' ? env['QWEN4_LLAMA_SERVER'] ?? 'llama-server' : 'llama-server'
    return [executable, '--model', model, '--alias', alias, ...listen, '--api-key-file', keyFile, '--ctx-size', String(context),
      '--parallel', '1', '--threads', '4', '--n-gpu-layers', '99', '--jinja',
      ...(kv ? ['--flash-attn', 'on', '--cache-type-k', kv, '--cache-type-v', kv] : []),
      ...(backend.mode === 'qwen4' ? [
        '--fit', 'off', '--mmproj', join(dirname(model), QWEN4_MMPROJ),
        '--load-mode', 'mmap', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU',
        '--spec-type', 'draft-mtp', '--spec-draft-n-max', '2',
        '--spec-draft-type-k', 'q4_0', '--spec-draft-type-v', 'q4_0',
        '--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0.0',
        '--presence-penalty', '0.0', '--repeat-penalty', '1.0',
      ] : []),
    ]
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
