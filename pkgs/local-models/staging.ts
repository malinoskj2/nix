import { watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'

import { aliasName } from './catalog.ts'
import { readJson } from './storage.ts'
import { duration, human } from './transfer.ts'

export const stagingMarker = 'staging.json'
export const maxRequestBytes = 4096
export const maxRequestAliases = 16
const replyTimeoutMs = 5000

export const requestSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(['queued', 'load']),
  aliases: z.array(aliasName).min(1).max(maxRequestAliases),
})
export type StageRequest = z.infer<typeof requestSchema>

export const replySchema = z.strictObject({
  accepted: z.array(aliasName).max(maxRequestAliases),
  refused: z.record(z.string(), z.string().max(200)),
})
export type StageReply = z.infer<typeof replySchema>

export const markerSchema = z.object({
  alias: aliasName,
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().nonnegative(),
  started: z.number().int().nonnegative(),
})
export type StagingMarker = z.infer<typeof markerSchema>

export function requestSocket(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['LOCAL_MODELS_STAGE_SOCKET']
  if (configured !== undefined && configured !== '') return configured
  const runtime = env['XDG_RUNTIME_DIR']
  return join(runtime !== undefined && runtime !== '' ? runtime : `/run/user/${process.getuid?.() ?? 0}`, 'local-models', 'stage.sock')
}

export type RequestResult = { readonly reply: StageReply } | { readonly problem: string }

// The host service identifies the caller from the connection itself, so the request carries no identity.
export async function sendRequest(
  socketPath: string, kind: StageRequest['kind'], aliases: readonly string[], timeoutMs = replyTimeoutMs,
): Promise<RequestResult> {
  const wanted = [...new Set(aliases.map(alias => aliasName.parse(alias)))]
  if (wanted.length === 0) return { reply: { accepted: [], refused: {} } }
  if (wanted.length > maxRequestAliases) return { problem: `at most ${maxRequestAliases} aliases per request` }
  return new Promise<RequestResult>(resolve => {
    const socket = createConnection(socketPath)
    let text = ''
    const finish = (result: RequestResult): void => {
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(timeoutMs, () => { finish({ problem: `no reply from ${socketPath} within ${duration(timeoutMs)}` }) })
    socket.once('error', error => { finish({ problem: `${socketPath}: ${error.message}` }) })
    socket.setEncoding('utf8').on('data', (data: string) => {
      text += data
      const end = text.indexOf('\n')
      if (end === -1) {
        if (text.length > maxRequestBytes * 4) finish({ problem: 'oversized reply' })
        return
      }
      const parsed = replySchema.safeParse(parseJson(text.slice(0, end)))
      finish(parsed.success ? { reply: parsed.data } : { problem: lineProblem(text.slice(0, end)) })
    })
    socket.once('end', () => { finish({ problem: 'the stage service closed the connection without a reply' }) })
    socket.write(`${JSON.stringify({ version: 1, kind, aliases: wanted } satisfies StageRequest)}\n`)
  })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    return { invalid: String(error) }
  }
}

function lineProblem(line: string): string {
  const error = z.object({ error: z.string().max(200) }).safeParse(parseJson(line))
  return error.success ? error.data.error : 'malformed reply'
}

export async function hasCopy(directories: ReadonlyMap<string, string>, alias: string, key: string): Promise<boolean> {
  for (const directory of directories.values()) {
    if (await stat(join(directory, `${alias}-${key}`, 'manifest.json')).catch(() => undefined)) return true
  }
  return false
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
  const watchers: FSWatcher[] = []
  let wake = Promise.withResolvers<undefined>()
  const pause = async (ms: number): Promise<void> => {
    const timer = setTimeout(wake.resolve, ms, undefined)
    await wake.promise
    clearTimeout(timer)
    wake = Promise.withResolvers<undefined>()
  }
  try {
    for (const directory of tiers.values()) {
      try {
        const watcher = watch(directory, (_, name) => {
          if (name === `${alias}-${key}`) wake.resolve(undefined)
        })
        watcher.on('error', () => watcher.close())
        watchers.push(watcher)
      } catch {
        // A missing tier or unavailable inotify still gets the timed checks.
        continue
      }
    }
    return await waitForStage(tiers, alias, key, { ...options, pause })
  } finally {
    for (const watcher of watchers) watcher.close()
  }
}

async function waitForStage(
  tiers: ReadonlyMap<string, string>, alias: string, key: string, options: WaitOptions & { pause: (ms: number) => Promise<void> },
): Promise<'staged' | 'none' | 'stalled'> {
  const { appearMs, pollMs = 1000 } = options
  let stage = await findStage(tiers, alias, key)
  const appearBy = Date.now() + appearMs
  while (stage === undefined) {
    // A fast publication can move the whole stage between two directory scans.
    if (await hasCopy(tiers, alias, key)) return 'staged'
    if (Date.now() >= appearBy) return 'none'
    await options.pause(Math.min(pollMs, Math.max(0, appearBy - Date.now())))
    stage = await findStage(tiers, alias, key)
  }
  const started = Date.now()
  const { modified } = await treeUsage(stage.path)
  // An interrupted copy leaves its stage behind for inspection; don't wait on one that stopped long ago.
  if (started - modified >= options.stallMs) {
    if (await hasCopy(tiers, alias, key)) return 'staged'
    options.log(`local-models: an unfinished copy of ${alias} at ${stage.path} stopped ${duration(started - modified)} ago; loading without it`)
    return 'stalled'
  }
  return monitorStage(stage, started, options)
}

async function monitorStage(
  stage: Stage, started: number, options: WaitOptions & { pause: (ms: number) => Promise<void> },
): Promise<'staged' | 'stalled'> {
  const { log, intervalMs, stallMs, pollMs = 1000 } = options
  const { alias } = stage.marker
  const initial = await stagedBytes(stage)
  let last = initial
  let changed = started
  let reported = started
  log(`local-models: waiting for ${alias} to finish copying to the ${stage.tier} SSD: ${human(initial)} of ${human(stage.marker.bytes)}`)
  for (;;) {
    await options.pause(pollMs)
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
