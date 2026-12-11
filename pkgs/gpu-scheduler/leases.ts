import { randomUUID } from 'node:crypto'
import { open, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Job } from './admission.ts'
import { linux } from './linux.ts'

const json = JSON as JSON & { rawJSON: (source: string) => object }

export class LockBusy extends Error {}
export interface LockOptions {
  signal?: AbortSignal | undefined
  wait?: boolean
}

export function leaseJson(value: unknown, indent?: number): string {
  return json.stringify(value, (_key, field: unknown) =>
    typeof field === 'bigint' ? json.rawJSON(field.toString()) : field, indent)
}

function readJob(data: string): Job {
  const job: unknown = JSON.parse(data, (key, value: unknown, context?: { source?: string }) =>
    key === 'created_ns' && context?.source ? BigInt(context.source) : value)
  if (typeof job !== 'object' || job === null ||
    !('id' in job) || typeof job.id !== 'string' || !/^[0-9a-f]{32}$/u.test(job.id) ||
    !('label' in job) || typeof job.label !== 'string' ||
    !('origin' in job) || typeof job.origin !== 'string' ||
    !('pid' in job) || typeof job.pid !== 'number' || !Number.isSafeInteger(job.pid) ||
    !('mode' in job) || (job.mode !== 'shared' && job.mode !== 'exclusive' && job.mode !== 'decode') ||
    !('vram_mib' in job) || (job.mode === 'exclusive' ? job.vram_mib !== null :
      typeof job.vram_mib !== 'number' || !Number.isSafeInteger(job.vram_mib) || job.vram_mib <= 0) ||
    !('game' in job) || typeof job.game !== 'boolean' ||
    ('encode' in job && (typeof job.encode !== 'boolean' || (job.encode && (job.mode !== 'shared' || job.game)))) ||
    !('created_ns' in job) || typeof job.created_ns !== 'bigint' ||
    !('state' in job) || (job.state !== 'waiting' && job.state !== 'running')) {
    throw new Error('Invalid GPU lease record')
  }
  return job as Job
}

export class Scheduler {
  readonly headroom = 4096
  readonly directory: string
  private readonly mutex: FileHandle
  private readonly origin: string
  private takingLock = false

  private constructor(directory: string, mutex: FileHandle, origin: string) {
    this.directory = directory
    this.mutex = mutex
    this.origin = origin
  }

  static async open(directory: string, sandbox: string | undefined): Promise<Scheduler> {
    if (sandbox !== undefined && !(await stat(directory).catch(() => null))?.isDirectory()) {
      throw new Error('GPU lease directory is not mounted; restart the sandbox after updating the host')
    }
    await mkdir(directory, { mode: 0o700, recursive: true })
    return new Scheduler(directory, await open(join(directory, 'admission.lock'), 'a+', 0o600), sandbox || 'host')
  }

  async close(): Promise<void> {
    await this.mutex.close()
  }

  async locked<T>(action: () => Promise<T>, { signal, wait = true }: LockOptions = {}): Promise<T> {
    for (;;) {
      signal?.throwIfAborted()
      if (!this.takingLock && linux.lockFile(this.mutex.fd, true)) break
      if (!wait) throw new LockBusy('Admission lock is busy')
      await delay(20, undefined, signal ? { signal } : undefined)
    }
    this.takingLock = true
    try {
      return await action()
    } finally {
      this.takingLock = false
      linux.lockFile(this.mutex.fd, false)
    }
  }

  // Caller holds admission.lock. Unlocked files are stale and can be reaped.
  async jobs(ownId?: string): Promise<Job[]> {
    const paths = (await readdir(this.directory)).filter(path => path.endsWith('.json')).sort()
    const jobs = []
    for (const path of paths) {
      const record = await open(join(this.directory, path), 'r+')
      try {
        if (path !== `${ownId}.json` && linux.lockFile(record.fd, true)) {
          await unlink(join(this.directory, path))
        } else {
          jobs.push(readJob(await record.readFile('utf8')))
        }
      } finally {
        await record.close()
      }
    }
    return jobs
  }

  async enqueue(options: Pick<Job, 'mode' | 'vram_mib' | 'label' | 'game' | 'encode'>, lock?: LockOptions): Promise<{ job: Job, record: FileHandle }> {
    const job: Job = {
      id: randomUUID().replaceAll('-', ''),
      label: options.label,
      origin: this.origin,
      pid: process.pid,
      mode: options.mode,
      vram_mib: options.vram_mib,
      game: options.game,
      ...(options.encode ? { encode: true } : {}),
      created_ns: linux.realtimeNs(),
      // Games skip admission: owner policy is that a game never waits for the GPU.
      state: options.game ? 'running' : 'waiting',
    }
    return this.locked(async () => {
      const record = await open(join(this.directory, `${job.id}.json`), 'wx+', 0o600)
      try {
        if (!linux.lockFile(record.fd, true)) throw new Error('Cannot lock newly created lease')
        await this.write(record, job)
        return { job, record }
      } catch (error) {
        await record.close()
        throw error
      }
    }, lock)
  }

  async write(record: FileHandle, job: Job): Promise<void> {
    const data = Buffer.from(leaseJson(job))
    let offset = 0
    while (offset < data.length) {
      const { bytesWritten } = await record.write(data, offset, data.length - offset, offset)
      if (bytesWritten === 0) throw new Error('Cannot write GPU lease')
      offset += bytesWritten
    }
    await record.truncate(data.length)
  }
}
