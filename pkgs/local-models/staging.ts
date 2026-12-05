import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

import { aliasName } from './catalog.ts'
import { hasCode, readJson } from './storage.ts'
import { duration, human } from './transfer.ts'

export const stagingMarker = 'staging.json'
const maxRequestBytes = 16 * 1024
const maxRequestsPerRound = 256
const requestName = /^\d{13}-[0-9a-f-]{36}\.json$/u
const staleTemporaryMs = 60 * 60 * 1000

const requestSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['queued', 'load']),
  aliases: z.array(aliasName).min(1).max(64),
  origin: z.string().max(200),
})
type RequestKind = z.infer<typeof requestSchema>['kind']

export const markerSchema = z.object({
  alias: aliasName,
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().nonnegative(),
  started: z.number().int().nonnegative(),
})
export type StagingMarker = z.infer<typeof markerSchema>

export function requestDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['LOCAL_MODELS_REQUESTS']
  if (configured !== undefined && configured !== '') return configured
  const runtime = env['XDG_RUNTIME_DIR']
  return join(runtime !== undefined && runtime !== '' ? runtime : `/run/user/${process.getuid?.() ?? 0}`, 'local-models-stage')
}

// Sandboxes share this directory read-write, so the host service treats every file in it as untrusted.
export async function sendRequest(directory: string, kind: RequestKind, aliases: readonly string[]): Promise<boolean> {
  const wanted = [...new Set(aliases.map(alias => aliasName.parse(alias)))]
  if (wanted.length === 0) return true
  if (!(await stat(directory).catch(() => undefined))?.isDirectory()) return false
  const body = JSON.stringify({
    version: 1, kind, aliases: wanted, origin: process.env['AGENT_SANDBOX_INSTANCE'] ?? 'host',
  } satisfies z.infer<typeof requestSchema>)
  const id = `${String(Date.now()).padStart(13, '0')}-${randomUUID()}`
  const temporary = join(directory, `.${id}.tmp`)
  await writeFile(temporary, body, { mode: 0o600, flag: 'wx' })
  try {
    await rename(temporary, join(directory, `${id}.json`))
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return true
}

export interface RequestBatch {
  readonly order: readonly string[]
  readonly loads: ReadonlyMap<string, number>
}

type StageRequest = z.infer<typeof requestSchema>
type RequestRead = { readonly request: StageRequest } | { readonly problem: string }

async function readRequest(path: string): Promise<RequestRead> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    return { problem: hasCode(error, 'ELOOP') ? 'a symlink' : `unreadable (${String(error)})` }
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return { problem: 'not a regular file' }
    if (info.size > maxRequestBytes) return { problem: `larger than ${human(maxRequestBytes)}` }
    const parsed = requestSchema.safeParse(JSON.parse(await handle.readFile('utf8')))
    return parsed.success ? { request: parsed.data } : { problem: 'not a stage request' }
  } catch (error) {
    return { problem: `unreadable (${String(error)})` }
  } finally {
    await handle.close()
  }
}

async function dropStaleTemporary(path: string, now: number): Promise<void> {
  const info = await lstat(path).catch(() => undefined)
  if (info !== undefined && now - info.mtimeMs > staleTemporaryMs) await rm(path, { force: true, recursive: true })
}

export async function consumeRequests(directory: string, log: (message: string) => void, now = Date.now()): Promise<RequestBatch> {
  const order: string[] = []
  const loads = new Map<string, number>()
  let names: string[]
  try {
    names = (await readdir(directory)).sort()
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) return { order, loads }
    throw error
  }
  let consumed = 0
  for (const name of names) {
    const path = join(directory, name)
    if (name.startsWith('.') && name.endsWith('.tmp')) {
      await dropStaleTemporary(path, now)
      continue
    }
    if (consumed >= maxRequestsPerRound) break
    consumed += 1
    const read = requestName.test(name) ? await readRequest(path) : { problem: 'not named like a request' }
    await rm(path, { force: true, recursive: true })
    if ('problem' in read) {
      log(`local-models: ignored stage request ${JSON.stringify(name.slice(0, 80))}: ${read.problem}`)
      continue
    }
    for (const alias of read.request.aliases) {
      if (!order.includes(alias)) order.push(alias)
      loads.set(alias, (loads.get(alias) ?? 0) + 1)
    }
  }
  return { order, loads }
}

export interface Stage {
  readonly tier: string
  readonly path: string
  readonly marker: StagingMarker
}

async function treeUsage(path: string): Promise<{ bytes: number; modified: number }> {
  const info = await lstat(path).catch(() => undefined)
  if (info === undefined) return { bytes: 0, modified: 0 }
  if (!info.isDirectory()) return { bytes: info.isFile() ? info.size : 0, modified: info.mtimeMs }
  let bytes = 0
  let modified = info.mtimeMs
  for (const name of await readdir(path).catch(() => [])) {
    const child = await treeUsage(join(path, name))
    bytes += child.bytes
    modified = Math.max(modified, child.modified)
  }
  return { bytes, modified }
}

export async function findStage(tiers: ReadonlyMap<string, string>, alias: string, key: string): Promise<Stage | undefined> {
  for (const [tier, directory] of tiers) {
    const names = await readdir(directory).catch(() => [])
    for (const name of names) {
      if (!name.startsWith('.stage-')) continue
      const path = join(directory, name)
      const marker = markerSchema.safeParse(await readJson(join(path, stagingMarker)).catch(() => undefined))
      if (marker.success && marker.data.alias === alias && marker.data.key === key) return { tier, path, marker: marker.data }
    }
  }
  return undefined
}

export async function stagedBytes(stage: Pick<Stage, 'path'>): Promise<number> {
  return (await treeUsage(join(stage.path, 'model'))).bytes
}

export function transferLine(done: number, total: number, rate: number): string {
  const percent = total > 0 ? Math.min(100, (100 * done) / total) : 100
  const eta = rate > 0 && total > done ? `, ETA ${duration(((total - done) / rate) * 1000)}` : ''
  return `${human(done)} of ${human(total)} (${percent.toFixed(0)}%), ${human(rate)}/s${eta}`
}

export interface WaitOptions {
  readonly log: (message: string) => void
  readonly intervalMs: number
  readonly stallMs: number
  readonly appearMs: number
  readonly pollMs?: number
}

// Waits on another process's copy instead of reading the same bytes over the same link concurrently.
export async function awaitStage(
  tiers: ReadonlyMap<string, string>, alias: string, key: string, options: WaitOptions,
): Promise<'staged' | 'none' | 'stalled'> {
  const { log, intervalMs, stallMs, appearMs, pollMs = 1000 } = options
  let stage = await findStage(tiers, alias, key)
  const appearBy = Date.now() + appearMs
  while (stage === undefined && Date.now() < appearBy) {
    await delay(Math.min(pollMs, Math.max(0, appearBy - Date.now())))
    stage = await findStage(tiers, alias, key)
  }
  if (stage === undefined) return 'none'
  const started = Date.now()
  const { modified } = await treeUsage(stage.path)
  const initial = await stagedBytes(stage)
  // An interrupted copy leaves its stage behind for inspection; don't wait on one that stopped long ago.
  if (started - modified >= stallMs) {
    log(`local-models: an unfinished copy of ${alias} at ${stage.path} stopped ${duration(started - modified)} ago; loading without it`)
    return 'stalled'
  }
  let last = initial
  let changed = started
  let reported = started
  log(`local-models: waiting for ${alias} to finish copying to the ${stage.tier} SSD: ${human(initial)} of ${human(stage.marker.bytes)}`)
  for (;;) {
    await delay(pollMs)
    if (!(await stat(join(stage.path, stagingMarker)).catch(() => undefined))) {
      log(`local-models: copying ${alias} ended after ${duration(Date.now() - started)}`)
      return 'staged'
    }
    const now = Date.now()
    const bytes = await stagedBytes(stage)
    if (bytes !== last) {
      last = bytes
      changed = now
    } else if (now - changed >= stallMs) {
      log(`local-models: ${alias} copy made no progress for ${duration(now - changed)}; loading without it`)
      return 'stalled'
    }
    if (now - reported >= intervalMs) {
      reported = now
      const rate = (bytes - initial) / Math.max(1, (now - started) / 1000)
      log(`local-models: copying ${alias} to the ${stage.tier} SSD: ${transferLine(bytes, stage.marker.bytes, rate)}`)
    }
  }
}

export async function ensureRequestDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
}

export function progressIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = env['LOCAL_MODELS_LOAD_PROGRESS_SECONDS']?.trim() ?? ''
  const seconds = Number(value)
  if (value === '' || !Number.isFinite(seconds) || seconds < 0) return 30_000
  return seconds === 0 ? 0 : Math.max(1, seconds) * 1000
}

export function reportStaging(alias: string, tier: string, stage: Pick<Stage, 'path' | 'marker'>, options: {
  readonly intervalMs?: number
  readonly log?: (message: string) => void
} = {}): () => void {
  const { intervalMs = progressIntervalMs(), log = (message: string) => { process.stderr.write(`${message}\n`) } } = options
  if (intervalMs === 0) return () => undefined
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    busy = true
    stagedBytes(stage).then(bytes => {
      const rate = bytes / Math.max(1, (Date.now() - stage.marker.started) / 1000)
      log(`local-models: caching ${alias} on ${tier}: ${transferLine(bytes, stage.marker.bytes, rate)}`)
    }).catch(() => undefined).finally(() => { busy = false })
  }, intervalMs)
  timer.unref()
  return () => { clearInterval(timer) }
}
