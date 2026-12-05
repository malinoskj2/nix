import { constants } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { STATUS_CODES } from 'node:http'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { isStandalone } from './catalog.ts'
import type { RemoteFile } from './catalog.ts'
import { statIfPresent } from './storage.ts'

export const stalledExit = 75

export function human(bytes: number): string {
  if (bytes < 1024) return `${Math.floor(bytes)} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

interface WatchSettings {
  readonly progressMs: number
  readonly stallMs: number
  readonly onStall: () => void
  readonly log: (message: string) => void
}

type Progress = (bytes: number) => void

export class Watch {
  readonly #settings: WatchSettings

  constructor(settings: WatchSettings) {
    this.#settings = settings
  }

  async run<T>(
    label: string,
    total: number,
    operation: (progress: Progress, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { progressMs, stallMs, onStall, log } = this.#settings
    const controller = new AbortController()
    let current = 0
    let logged = 0
    let loggedAt = performance.now()
    let changedAt = loggedAt
    const timer = setInterval(
      () => {
        const now = performance.now()
        if (now - changedAt >= stallMs) {
          clearInterval(timer)
          log(
            `${label}: no progress at ${human(current)} of ${human(total)} for ${(stallMs / 1000).toFixed(0)}s; exiting for a restart`,
          )
          controller.abort()
          onStall()
        } else if (now - loggedAt >= progressMs) {
          const rate = (Math.max(0, current - logged) * 1000) / (now - loggedAt)
          log(`${label}: ${human(current)} of ${human(total)}, ${human(rate)}/s`)
          logged = current
          loggedAt = now
        }
      },
      Math.min(10_000, progressMs, stallMs / 4),
    )
    try {
      return await operation((bytes) => {
        if (bytes !== current) changedAt = performance.now()
        current = bytes
      }, controller.signal)
    } finally {
      clearInterval(timer)
    }
  }
}

export interface HubSettings {
  readonly endpoint: URL
  readonly token: string | undefined
  readonly offline: boolean
}

export function remoteUrl(file: RemoteFile, endpoint: URL): URL {
  if (isStandalone(file)) return new URL(file.url)
  const encode = (path: string): string => path.split('/').map(encodeURIComponent).join('/')
  return new URL(
    `${endpoint.href.replace(/\/+$/u, '')}/${encode(file.repository)}/resolve/${file.revision}/${encode(file.path)}`,
  )
}

class RetryableTransfer extends Error {
  override readonly name = 'RetryableTransfer'
}

const hubRepositoryUrl = /^https?:\/\/[^/]+\/(?:api\/(?:models|datasets|spaces)\/.+|.+\/resolve\/.+)/u

function hubFailure(response: Response): 'gated' | 'missing-repo' | 'other' {
  const code = response.headers.get('x-error-code')
  if (code === 'GatedRepo') return 'gated'
  if (code === 'RevisionNotFound' || code === 'EntryNotFound') return 'other'
  const message = response.headers.get('x-error-message')
  if (message === 'Access to this resource is disabled.') return 'other'
  if (code === 'RepoNotFound') return 'missing-repo'
  if (
    response.status === 401 &&
    message !== 'Invalid credentials in Authorization header' &&
    hubRepositoryUrl.test(response.url)
  ) {
    return 'missing-repo'
  }
  return 'other'
}

export class HttpTransferError extends Error {
  override readonly name = 'HttpTransferError'
  readonly status: number
  readonly #hubFailure: ReturnType<typeof hubFailure>

  constructor(response: Response) {
    super(`HTTP ${response.status} ${STATUS_CODES[response.status] ?? 'Unknown status'}`)
    this.status = response.status
    this.#hubFailure = hubFailure(response)
  }

  get retryable(): boolean {
    return this.status === 408 || this.status === 429 || this.status >= 500
  }

  requiresHubAccess(gated: boolean): boolean {
    return (
      this.#hubFailure === 'gated' ||
      (this.status === 401 && (gated || this.#hubFailure !== 'missing-repo')) ||
      (this.status === 403 && gated)
    )
  }
}

function usableUrl(url: URL): boolean {
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
}

async function fetchHeaders(url: URL, headers: Headers): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 30_000)
  try {
    return await fetch(url, { headers, redirect: 'manual', signal: controller.signal })
  } catch (error) {
    throw new RetryableTransfer('File request failed before receiving headers', { cause: error })
  } finally {
    clearTimeout(timeout)
  }
}

async function get(url: URL, options: { offset: number; token: string | undefined }): Promise<Response> {
  const headers = new Headers({ 'accept-encoding': 'identity' })
  if (options.offset) headers.set('range', `bytes=${options.offset}-`)
  if (options.token !== undefined) headers.set('authorization', `Bearer ${options.token}`)
  for (let redirects = 0; redirects <= 8; redirects++) {
    if (!usableUrl(url)) throw new Error('Unsupported file URL')
    const response = await fetchHeaders(url, headers)
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (location === null || location === '') throw new Error('File redirect has no location')
    const next = new URL(location, url)
    if (next.origin !== url.origin) headers.delete('authorization')
    if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('Insecure file redirect')
    url = next
  }
  throw new Error('Too many file redirects')
}

function startOffset(response: Response, offset: number, size: number): number {
  if (response.status === 200) return 0
  if (response.status !== 206) throw new HttpTransferError(response)
  const range = response.headers.get('content-range')
  if (!offset || range !== `bytes ${offset}-${size - 1}/${size}`) {
    throw new Error('File response did not honor the requested byte range')
  }
  return offset
}

interface Transfer {
  readonly url: URL
  readonly size: number
  readonly partial: string
  readonly restart?: string
  readonly token?: string
  readonly verifyStore: () => Promise<void>
}

async function writeResponse(
  response: Response,
  transfer: Transfer,
  offset: number,
  progress: Progress,
): Promise<void> {
  const start = startOffset(response, offset, transfer.size)
  const length = response.headers.get('content-length')
  if (length !== null && Number(length) !== transfer.size - start)
    throw new Error('Unexpected file response length')
  const body = response.body
  if (!body) throw new Error('File response has no body')
  await transfer.verifyStore()
  const handle = await open(
    transfer.partial,
    constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o644,
  )
  const reader = body.getReader()
  try {
    if (start === 0) await handle.truncate(0)
    let position = start
    progress(position)
    for (;;) {
      const result = await reader.read().catch((error: unknown) => {
        throw new RetryableTransfer('File response interrupted', { cause: error })
      })
      if (result.done) break
      const chunk = result.value
      if (position + chunk.length > transfer.size) throw new Error('Response exceeds pinned file size')
      let written = 0
      while (written < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, written, chunk.length - written, position)
        if (bytesWritten === 0) throw new Error('File write made no progress')
        written += bytesWritten
        position += bytesWritten
        progress(position)
      }
    }
    if (position !== transfer.size) throw new RetryableTransfer('File response ended before the expected size')
    await handle.sync()
  } finally {
    reader.releaseLock()
    await handle.close()
  }
}

async function resumeOffset(partial: string, size: number): Promise<number> {
  const existing = await statIfPresent(partial, { follow: false })
  if (!existing) return 0
  if (existing.isSymbolicLink()) {
    await rm(partial)
    return 0
  }
  if (!existing.isFile()) throw new Error('Partial download is not a file')
  if (existing.size <= BigInt(size)) return Number(existing.size)
  await quarantine(partial)
  return 0
}

export async function transferFile(transfer: Transfer, progress: Progress): Promise<string> {
  const { partial, size, url, verifyStore } = transfer
  await verifyStore()
  await mkdir(dirname(partial), { recursive: true })
  for (let attempt = 1; ; attempt++) {
    await verifyStore()
    const offset = await resumeOffset(partial, size)
    progress(offset)
    if (offset > 0 && offset === size) return partial
    try {
      const response = await get(url, { offset, token: transfer.token })
      try {
        const path = (offset > 0 && response.status === 200 ? transfer.restart : undefined) ?? partial
        await writeResponse(response, { ...transfer, partial: path }, offset, progress)
        return path
      } finally {
        // An errored stream rejects cancel with its original network error.
        await response.body?.cancel().catch(() => undefined)
      }
    } catch (error) {
      const retryable = error instanceof RetryableTransfer || (error instanceof HttpTransferError && error.retryable)
      if (!retryable || attempt === 4) throw error
      await delay(250 * 2 ** (attempt - 1))
    }
  }
}

export async function quarantine(path: string): Promise<void> {
  await rename(path, `${path}.damaged-${process.hrtime.bigint()}`)
}
