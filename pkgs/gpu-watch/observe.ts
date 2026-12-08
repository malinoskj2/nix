import { constants } from 'node:fs'
import { open, opendir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { parseLease } from './watch.ts'
import type { Activity, Lease, Observation } from './watch.ts'

// eslint-disable-next-line @typescript-eslint/strict-void-return -- Node explicitly supports promisifying execFile, whose callback overload also returns the child.
export const execute = promisify(execFile)
export const commandLimits = { timeout: 10_000, maxBuffer: 64 * 1024, encoding: 'utf8' } as const

export async function boundedRead(path: string, limit = 64 * 1024): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Observation is not a regular file')
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > limit) throw new Error('Observation exceeds byte limit')
    return buffer.toString('utf8', 0, length)
  } finally {
    await handle.close()
  }
}

async function names(path: string, limit: number): Promise<string[]> {
  const result: string[] = []
  const directory = await opendir(path)
  for await (const entry of directory) {
    if (result.length >= limit) throw new Error('Observation exceeds directory limit')
    result.push(entry.name)
  }
  return result.sort()
}

function vanished(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')
}

function inaccessible(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM')
}

export function processActivity(stat: string, io: string): Activity {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u)
  const start = fields[19]
  const user = Number(fields[11])
  const system = Number(fields[12])
  const read = Number(/^read_bytes:\s*(\d+)$/mu.exec(io)?.[1])
  const write = Number(/^wchar:\s*(\d+)$/mu.exec(io)?.[1])
  if (start === undefined || start === '' || ![user, system, read, write].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid process counters')
  }
  return { identity: start, cpu: user + system, read, write, loading: '' }
}

async function loadingSignal(path: string): Promise<string> {
  // Follow only this proc descriptor; never drain a pipe, terminal or socket.
  const descriptor = join(path, 'fd/2')
  if (!(await stat(descriptor)).isFile()) return ''
  const file = await open(descriptor, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY)
  try {
    const info = await file.stat()
    if (!info.isFile()) return ''
    const bytes = Buffer.alloc(8192)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, Math.max(0, info.size - bytes.length))
    const progress = bytes.toString('utf8', 0, bytesRead).split('\n').filter(line =>
      /^local-models: .+ in page cache or read: /u.test(line)).at(-1)
    return progress !== undefined ? createHash('sha256').update(progress).digest('hex') : ''
  } finally {
    await file.close()
  }
}

async function readLeases(directory: string, issues: string[]): Promise<Lease[]> {
  const leases: Lease[] = []
  try {
    for (const file of await names(directory, 512)) {
      if (!/^[a-f0-9]{32}\.json$/u.test(file)) continue
      try {
        const value: unknown = JSON.parse(await boundedRead(join(directory, file)))
        const lease = parseLease(value)
        if (`${lease.id}.json` !== file || leases.length >= 256) throw new Error('Invalid lease filename or count')
        leases.push(lease)
      } catch (error) {
        if (!vanished(error)) issues.push(`lease ${file}: unreadable or changing record`)
      }
    }
  } catch (error) {
    issues.push(`scheduler unavailable: ${String(error).slice(0, 200)}`)
  }
  return leases
}

async function readProcess(path: string, ids: ReadonlySet<string>): Promise<{ id: string, current: Activity } | null> {
  if ((await stat(path)).uid !== process.getuid?.()) return null
  const environment = await boundedRead(join(path, 'environ'))
  const id = environment.split('\0').find(field => field.startsWith('GPU_LEASE_ID='))?.slice(13)
  if (id === undefined || !ids.has(id)) return null
  const before = await boundedRead(join(path, 'stat'))
  const current = processActivity(before, await boundedRead(join(path, 'io')))
  const loading = await loadingSignal(path).catch((error: unknown) => {
    if (!vanished(error)) throw error
    return ''
  })
  const after = processActivity(await boundedRead(join(path, 'stat')), 'read_bytes: 0\nwchar: 0')
  if (current.identity !== after.identity) throw new Error('Process identity changed')
  return { id, current: { ...current, loading } }
}

async function readProcesses(leases: readonly Lease[], procRoot: string, issues: string[]): Promise<Record<string, Activity>> {
  const activity: Record<string, Activity> = {}
  const ids = new Set(leases.filter(lease => lease.state === 'running').map(lease => lease.id))
  if (ids.size === 0) return activity
  const pids = await names(procRoot, 8192).catch((error: unknown) => {
    issues.push(`process scan unavailable: ${String(error).slice(0, 200)}`)
    return []
  })
  let matched = 0
  for (const pid of pids) {
    if (!/^\d+$/u.test(pid)) continue
    const observed = await readProcess(join(procRoot, pid), ids).catch((error: unknown) => {
      // Protected same-UID processes cannot be attributed. A hidden workload still
      // leaves its running lease visible for the no-visible-workload check.
      if (!vanished(error) && !inaccessible(error) && issues.length < 32) issues.push(`process ${pid}: observation unavailable`)
      return null
    })
    if (!observed) continue
    matched += 1
    if (matched > 256) {
      issues.push('Tagged process count exceeds limit')
      break
    }
    const { id, current } = observed
    const old = activity[id]
    activity[id] = {
      identity: `${old?.identity ?? ''}${pid}:${current.identity};`,
      cpu: (old?.cpu ?? 0) + current.cpu,
      read: (old?.read ?? 0) + current.read,
      write: (old?.write ?? 0) + current.write,
      loading: `${old?.loading ?? ''}${current.loading}`,
    }
  }
  return activity
}

export async function observe(directory: string, procRoot = '/proc'): Promise<Observation> {
  const issues: string[] = []
  const leases = await readLeases(directory, issues)
  const activity = await readProcesses(leases, procRoot, issues)
  let gpuBusy: boolean | null = null
  try {
    const { stdout } = await execute('nvidia-smi', ['--id=0', '--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], commandLimits)
    const value = stdout.trim()
    if (!/^\d+$/u.test(value) || Number(value) > 100) throw new Error('Invalid GPU utilization')
    gpuBusy = Number(value) > 0
  } catch (error) {
    issues.push(`GPU probe unavailable: ${String(error).slice(0, 200)}`)
  }
  return { leases, activity, gpuBusy, issues }
}
