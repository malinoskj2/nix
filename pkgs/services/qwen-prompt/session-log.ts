import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { hasCode, linux } from './processes.ts'

function held(path: string): boolean {
  let fd: number
  try {
    fd = openSync(path, 'r+')
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
  try {
    return !linux.lockFile(fd, true)
  } finally {
    closeSync(fd)
  }
}

function sessionTime(now: Date): string {
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), '-', now.getHours(), now.getMinutes(), now.getSeconds()]
  return stamp.map(part => String(part).padStart(typeof part === 'number' ? 2 : 1, '0')).join('')
}

function pruneLogs(state: string, launcher: string, kept: number): void {
  const earlier = readdirSync(state).flatMap(name => {
    if (!name.startsWith(`${launcher}-`) || !/^\d{8}-\d{6}-\w+\.log$/u.test(name.slice(launcher.length + 1))) return []
    const path = join(state, name)
    const stat = statSync(path, { throwIfNoEntry: false })
    return stat ? [{ path, modified: stat.mtimeMs }] : []
  }).sort((a, b) => a.modified - b.modified || a.path.localeCompare(b.path))

  for (const { path } of earlier.slice(0, Math.max(earlier.length - kept + 1, 0))) {
    const lock = `${path.slice(0, -4)}.lock`
    if (held(lock)) continue
    for (const file of [path, `${path}.1`, lock]) rmSync(file, { force: true })
  }
}

interface SessionLog {
  path: string
  close: () => void
}

export function sessionLog(state: string, launcher: string, kept = 10, now = new Date()): SessionLog {
  mkdirSync(state, { recursive: true })
  pruneLogs(state, launcher, kept)

  for (;;) {
    const stem = join(state, `${launcher}-${sessionTime(now)}-${randomBytes(8).toString('hex')}`)
    const lock = `${stem}.lock`
    const path = `${stem}.log`
    let fd: number
    try {
      fd = openSync(lock, 'wx+', 0o600)
    } catch (error) {
      if (hasCode(error, 'EEXIST')) continue
      throw error
    }
    try {
      if (!linux.lockFile(fd, true)) throw new Error('Cannot lock newly created session log')
      closeSync(openSync(path, 'wx', 0o600))
      return { path, close: () => closeSync(fd) }
    } catch (error) {
      closeSync(fd)
      rmSync(lock, { force: true })
      if (!hasCode(error, 'EEXIST')) throw error
    }
  }
}

export class BoundedLog {
  private fd: number
  private size: number
  private readonly path: string
  private readonly limit: number
  private closed = false
  private stream?: Readable
  private drained?: Promise<void>

  constructor(path: string, limit = 8 * 1024 * 1024) {
    this.path = path
    this.limit = limit
    this.fd = openSync(path, 'a')
    this.size = fstatSync(this.fd).size
  }

  write(data: Buffer): void {
    for (let offset = 0; offset < data.length && !this.closed;) {
      if (this.size >= this.limit) {
        closeSync(this.fd)
        renameSync(this.path, `${this.path}.1`)
        this.fd = openSync(this.path, 'a')
        this.size = 0
      }
      const written = writeSync(this.fd, data, offset, Math.min(this.limit - this.size, data.length - offset))
      this.size += written
      offset += written
    }
  }

  follow(stream: Readable): void {
    this.stream = stream
    this.drained = this.copy(stream)
    void this.drained.catch(() => undefined)
  }

  private async copy(stream: Readable): Promise<void> {
    for await (const data of stream) {
      if (!Buffer.isBuffer(data)) throw new TypeError('Expected binary llama-swap output')
      this.write(data)
    }
  }

  private closeFile(): void {
    this.closed = true
    this.stream?.destroy()
    closeSync(this.fd)
  }

  async close(): Promise<void> {
    const timer = new AbortController()
    try {
      if (this.drained) await Promise.race([this.drained, delay(5000, undefined, { signal: timer.signal })])
    } finally {
      timer.abort()
      this.closeFile()
    }
  }
}
