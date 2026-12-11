import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { Selection } from './arguments.ts'
import { deepseekCommand } from './deepseek.ts'
import { hasCode, lockFile, start, stop, waitFor } from './processes.ts'
import type { Command } from './processes.ts'
import type { Settings } from './settings.ts'

export const QWEN4 = ['qwen4-35b-a3b', 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'] as const
export const QWEN4_TITLE = 'Qwen 4 35B-A3B'
export const QWEN4_MMPROJ = 'mmproj-BF16.gguf'
export const QWEN4_CHECKPOINT = ['qwen4-35b-a3b-fp8', 'config.json'] as const
export const UNCENSORED = ['qwen4-35b-a3b-uncensored', 'Qwen4-35B-A3B-Uncensored-NVFP4.basalt'] as const
export const UNCENSORED_TITLE = 'Qwen 4 35B-A3B Uncensored'

export const BONSAI = ['ternary-bonsai-2.5-27b', 'Ternary-Bonsai-2.5-27B-Q2_0.gguf'] as const

export const BONSAI_LONG = { context: 262144, output: 16384, backend: { mode: 'dense', kv: 'q8_0' } } as const
// Long-prompt tests peaked at 25,756 MiB for Basalt FP16 and 26,256 MiB for the llama.cpp profile.
export const QWEN4_LONG = {
  context: 262144, output: 4096, reasoningEfforts: ['high', 'xhigh', 'low'],
  backend: { mode: 'qwen4' },
} as const

// The uncensored pack is a published Basalt 0.7 pack, served with basalt-a3b's engine settings.
export const UNCENSORED_LONG = { ...QWEN4_LONG, backend: { mode: 'basalt-model' } } as const

export function qwen4Basalt(pack: string): Omit<typeof QWEN4_LONG, 'backend'> & { backend: { mode: 'basalt'; pack: string } } {
  return { ...QWEN4_LONG, backend: { mode: 'basalt', pack } } as const
}

export function modelEntry(selection: Selection): readonly [string, string] {
  if (selection.variant === 'bonsai') return BONSAI
  return selection.variant === 'regular' ? QWEN4 : UNCENSORED
}

export function serverBinary(selection: Selection, basalt = false): string {
  if (selection.variant === 'uncensored') return 'basalt-server'
  return basalt && selection.variant === 'regular' ? 'basalt-server' : 'llama-server'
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

function digests(config: Settings, alias: string) {
  return files(entries(join(config.models, 'catalog.json'))[alias])
}

interface PackKind {
  readonly engine: 'basalt'
  readonly title: string
  readonly alias: string
  readonly legacy: string
  readonly source: Record<string, unknown>
  readonly contents: readonly string[]
  readonly json: readonly string[]
  readonly size: string
  readonly populate: (config: Settings, path: string, signal?: AbortSignal) => Promise<void>
}

export const BASALT_PACK = 'model.basalt'

function basaltKind(config: Settings): PackKind {
  const [alias] = QWEN4_CHECKPOINT
  const checkpoint = Object.fromEntries(digests(config, alias).map(file => [file.target, file.digest]))
  const basalt = config.env['QWEN_BASALT_PACK_IDENTITY']
  if (!basalt) throw new Error('QWEN_BASALT_PACK_IDENTITY is not set')
  return {
    engine: 'basalt', title: 'Basalt', alias, legacy: join(dirname(config.cache), 'basalt', alias),
    source: { checkpoint, basalt }, contents: [BASALT_PACK], json: [], size: '45 GB',
    populate: async (settings, path, signal) => {
      await mkdir(path, { recursive: true })
      const out = join(path, BASALT_PACK)
      const convert = ['basalt-convert', '--checkpoint', '"$MODEL_LOAD_ROOT/$1"', '--out', '"$2"', '--workers', '4'].join(' ')
      const command: Command = hasModelTiers(settings)
        ? ['local-models', 'run', '--root', settings.models, alias, '--', 'sh', '-c', `exec ${convert}`, 'sh', alias, out]
        : ['basalt-convert', '--checkpoint', dirname(resolveModel(settings, QWEN4_CHECKPOINT)), '--out', out, '--workers', '4']
      const code = await packCommand(settings, command, signal)
      if (code !== 0) throw new Error(`basalt-convert exited with code ${String(code)}`)
    },
  }
}

function packComplete(pack: string, kind: PackKind): boolean {
  try {
    for (const name of kind.contents) if (!statSync(join(pack, name)).size) return false
    for (const name of kind.json) json(join(pack, name))
    return isDeepStrictEqual(json(join(pack, 'source.json')), kind.source)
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

function packDestination(config: Settings, kind: PackKind): PackDestination {
  const { legacy } = kind
  const catalog = record(json(join(config.models, 'catalog.json')))
  if (catalog['cacheTiers'] === undefined) return { final: legacy, legacy }
  const stores = record(catalog['stores'])
  const mediaName = catalog['defaultStore']
  const media = typeof mediaName === 'string' ? stores[mediaName] : undefined
  if (typeof media !== 'string') throw new TypeError('Invalid media store')
  const key = createHash('sha256').update(JSON.stringify(kind.source)).digest('hex')
  return {
    final: join(media, 'generated', kind.engine, kind.alias, key),
    legacy,
    media,
  }
}

function existingPack(config: Settings, paths: PackDestination, kind: PackKind): boolean {
  if (paths.media === undefined) return packComplete(paths.final, kind)
  try {
    return packComplete(probe(config, ['--generated', paths.final]), kind)
  } catch (error) {
    // An unavailable pack is a normal discovery result. Propagate unexpected errors.
    if (error instanceof Error && ('status' in error || 'code' in error)) return false
    throw error
  }
}

interface PackBuild {
  readonly kind: PackKind
  readonly paths: PackDestination
  readonly signal?: AbortSignal | undefined
}

async function populatePack(config: Settings, { kind, signal }: Omit<PackBuild, 'paths'>, path: string): Promise<void> {
  process.stderr.write(`Preparing ${kind.title}'s pack for ${kind.alias} (once, about ${kind.size}) ...\n`)
  await kind.populate(config, path, signal)
  await writeFile(join(path, 'source.json'), JSON.stringify(kind.source))
}

async function publishMediaPack(config: Settings, options: PackBuild): Promise<void> {
  const { paths, kind, signal } = options
  if (config.env['LOCAL_MODELS_READ_ONLY'] === '1')
    throw new Error(`Prepare the ${kind.title} pack on the host before using it in the sandbox`)
  const publish = async (input: string): Promise<void> => {
    const code = await packCommand(config, ['local-models', 'publish-pack', '--root', config.models, input, paths.final], signal)
    if (code !== 0 && !existingPack(config, paths, kind))
      throw new Error(`${kind.title} pack publication exited with code ${String(code)}`)
  }
  if (packComplete(paths.legacy, kind)) return publish(paths.legacy)
  const checked = await packCommand(config, ['local-models', 'publish-pack', '--root', config.models, '--dry-run', paths.final], signal)
  if (checked !== 0) throw new Error(`Media is unavailable for ${kind.title} pack publication`)
  const staging = await mkdtemp(join(dirname(paths.legacy), '.media-pack-'))
  try {
    const built = join(staging, 'pack')
    await populatePack(config, options, built)
    if (!packComplete(built, kind)) throw new Error(`${kind.title}'s pack for ${kind.alias} is incomplete`)
    await publish(built)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function buildPack(config: Settings, options: PackBuild): Promise<void> {
  const { paths, kind } = options
  const { final, media } = paths
  if (media !== undefined) return publishMediaPack(config, options)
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
    if (!packComplete(built, kind)) throw new Error(`${kind.title}'s pack for ${kind.alias} is incomplete`)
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

function prepared(config: Settings, kind: PackKind): string | undefined {
  const paths = packDestination(config, kind)
  if (paths.media !== undefined) return existingPack(config, paths, kind) ? paths.final : undefined
  return packComplete(paths.legacy, kind) ? paths.legacy : undefined
}

async function preparePack(config: Settings, kind: PackKind, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const selected = config.env['MODEL_GENERATED_PATH']
  if (selected !== undefined) {
    if (!packComplete(selected, kind)) throw new Error(`Incomplete leased ${kind.title} pack at ${selected}`)
    return selected
  }
  const paths = packDestination(config, kind)
  if (existingPack(config, paths, kind)) return paths.final

  await mkdir(dirname(paths.legacy), { recursive: true })
  const lock = await lockFile(`${paths.legacy}.lock`, { signal })
  try {
    if (!existingPack(config, paths, kind)) await buildPack(config, { kind, paths, signal })
    return paths.final
  } finally {
    await lock.close()
  }
}

export class BasaltUnavailable extends Error {}

function basaltSource(config: Settings): PackKind {
  try {
    if (!enabledModel(config, QWEN4_CHECKPOINT[0])) throw new BasaltUnavailable(`${QWEN4_CHECKPOINT[0]} is not in the model catalog`)
    return basaltKind(config)
  } catch (error) {
    if (error instanceof BasaltUnavailable) throw error
    throw new BasaltUnavailable(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

export function preparedBasaltPack(config: Settings): string | undefined {
  try {
    return prepared(config, basaltSource(config))
  } catch (error) {
    if (error instanceof BasaltUnavailable) return undefined
    throw error
  }
}

// Basalt needs a pack converted from Qwen's FP8 checkpoint. Where it cannot be prepared, Qwen 4 runs on llama.cpp.
export async function basaltPack(config: Settings, signal?: AbortSignal): Promise<string> {
  const kind = basaltSource(config)
  if (config.env['MODEL_GENERATED_PATH'] === undefined && config.env['LOCAL_MODELS_READ_ONLY'] === '1') {
    const pack = prepared(config, kind)
    if (pack === undefined) throw new BasaltUnavailable('Basalt\'s pack is not prepared; run qwen-prompt once on the host')
    return pack
  }
  try {
    return await preparePack(config, kind, signal)
  } catch (error) {
    signal?.throwIfAborted()
    throw new BasaltUnavailable(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

export async function qwen4Pack(config: Settings, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return await basaltPack(config, signal)
  } catch (error) {
    if (!(error instanceof BasaltUnavailable)) throw error
    process.stderr.write(`Qwen 4 runs on llama.cpp: ${error.message}\n`)
    return undefined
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
  | { mode: 'basalt'; pack: string }
  | { mode: 'basalt-model' }
  | { mode: 'deepseek'; env: NodeJS.ProcessEnv }

export async function serverCommand(server: Server, backend: Backend, env: NodeJS.ProcessEnv = process.env): Promise<Command> {
  const { model, port, key, context, directory, alias } = server
  const listen = ['--host', '127.0.0.1', '--port', String(port)]
  if (backend.mode === 'basalt') {
    const keyFile = join(directory, `${alias}.key`)
    await writeFile(keyFile, `${key}\n`, { flag: 'wx', mode: 0o600 })
    // On the 32 GiB desktop GPU, leave room for the desktop and long-prompt scratch.
    return ['basalt-server', '--model', join(backend.pack, BASALT_PACK), '--alias', alias, ...listen, '--api-key-file', keyFile,
      '--max-context', String(context), '--kv', 'fp16', '--vision', 'cpu', '--vram-reserve-mib', '2048', '--reasoning-effort', 'high']
  }
  if (backend.mode === 'basalt-model') {
    const keyFile = join(directory, `${alias}.key`)
    await writeFile(keyFile, `${key}\n`, { flag: 'wx', mode: 0o600 })
    // The 47 GB pack exceeds the GPU, so its per-layer embeddings stream from the SSD as basalt-a3b's NVMe alias does.
    return [env['QWEN_UNCENSORED_BASALT_SERVER'] ?? 'basalt-server', '--model', model, '--alias', alias, ...listen,
      '--api-key-file', keyFile, '--max-context', String(context), '--max-running', '1', '--kv', 'int8', '--vision', 'cpu',
      '--ple-io', 'direct', '--drafter', 'dflash2', '--resident-budget-gib', '2', '--vram-reserve-mib', '2048',
      '--reasoning-effort', 'high']
  }
  if (backend.mode === 'dense' || backend.mode === 'qwen4') {
    const keyFile = join(directory, `${alias}.key`)
    await writeFile(keyFile, `${key}\n`, { flag: 'wx', mode: 0o600 })
    const kv = backend.mode === 'qwen4' ? 'q4_0' : backend.kv
    const executable = backend.mode === 'qwen4' ? env['QWEN4_LLAMA_SERVER'] ?? 'llama-server' : 'llama-server'
    return [executable, '--model', model, '--alias', alias, ...listen, '--api-key-file', keyFile, '--ctx-size', String(context),
      '--parallel', '1', '--threads', '4', '--n-gpu-layers', '99', '--jinja',
      ...(kv ? ['--flash-attn', 'on', '--cache-type-k', kv, '--cache-type-v', kv] : []),
      ...(backend.mode === 'qwen4' ? [
        '--fit', 'off', '--mmproj', join(dirname(model), QWEN4_MMPROJ), '--no-mmproj-offload',
        '--load-mode', 'mmap', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU', '--n-cpu-moe', '3',
        '--spec-type', 'draft-mtp', '--spec-draft-n-max', '3', '--spec-draft-n-ubatch', '64',
        '--spec-draft-type-k', 'q4_0', '--spec-draft-type-v', 'q4_0',
        '--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0.0',
        '--presence-penalty', '0.0', '--repeat-penalty', '1.0',
      ] : []),
    ]
  }

  return deepseekCommand(server, backend.env)
}
