import { execFile } from 'node:child_process'
import { open, stat } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { getuid } from 'node:process'
import { promisify } from 'node:util'
import type { Allocations, GpuMemory } from './admission.ts'
import { linux } from './linux.ts'

const execute = promisify(execFile)
const socketTimeout = 8000
const maximumResponse = 1024 * 1024
const leaseId = /^[0-9a-f]{32}$/u
export interface ProbeOptions {
  signal?: AbortSignal | undefined
  onProbe?: (pid: number | undefined) => void
}

interface Snapshot {
  total_mib: number
  used_mib: number
  allocations_mib: Allocations
}

export interface Observation {
  memory: GpuMemory
  allocations: Allocations | null
}

async function probe(args: string[], { signal, onProbe }: ProbeOptions = {}): Promise<string> {
  signal?.throwIfAborted()
  const running = execute('nvidia-smi', [...args, '--format=csv,noheader,nounits'], {
    timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  })
  onProbe?.(running.child.pid)
  const closed = new Promise<void>(resolve => { running.child.once('close', () => { resolve() }) })
  try {
    // execFile can reject on abort before libuv has collected the child.
    return (await running).stdout
  } finally {
    await closed
    onProbe?.(undefined)
  }
}

function csv(row: string, columns: number): string[] {
  const fields = row.trim().split(',').map(value => value.trim())
  if (fields.length !== columns) throw new Error('Invalid GPU memory telemetry')
  return fields
}

function integer(value: string): number {
  return /^[+-]?\d+$/u.test(value) ? Number(value) : NaN
}

function validMemory(total: unknown, used: unknown): total is number {
  return typeof total === 'number' && Number.isSafeInteger(total) && total > 0 &&
    typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 && used <= total
}

function snapshotFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateSnapshot(value: unknown): Snapshot {
  if (!snapshotFields(value)) throw new Error('Invalid GPU attribution telemetry')
  const { total_mib: total, used_mib: used, allocations_mib: allocations } = value
  if (typeof used !== 'number' || !validMemory(total, used) || !snapshotFields(allocations)) {
    throw new Error('Invalid GPU attribution telemetry')
  }
  const valid: Record<string, number> = {}
  let attributed = 0
  for (const [id, amount] of Object.entries(allocations)) {
    if (!leaseId.test(id) || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) {
      throw new Error('Invalid GPU attribution telemetry')
    }
    valid[id] = amount
    attributed += amount
  }
  if (attributed > used) throw new Error('Invalid GPU attribution telemetry')
  return { total_mib: total, used_mib: used, allocations_mib: valid }
}

async function processLease(pid: string): Promise<string> {
  const path = `/proc/${pid}`
  try {
    if ((await stat(path)).uid !== getuid?.()) return ''
    const handle = await open(`${path}/environ`, 'r')
    try {
      const buffer = Buffer.allocUnsafe(maximumResponse)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
        if (bytesRead === 0) break
        length += bytesRead
      }
      const field = buffer.toString('utf8', 0, length).split('\0').find(item => item.startsWith('GPU_LEASE_ID='))
      return field?.slice('GPU_LEASE_ID='.length) ?? ''
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}

export async function hostGpuSnapshot(readLease = processLease, options?: ProbeOptions): Promise<Snapshot> {
  const processes = await probe(['--query-compute-apps=gpu_uuid,pid,used_gpu_memory'], options)
  const info = await probe(['--id=0', '--query-gpu=uuid,memory.total,memory.used'], options)
  const [gpu, total = '', used = ''] = csv(info, 3)
  const allocations: Record<string, number> = {}
  const seen = new Set<string>()
  for (const row of processes.split('\n')) {
    options?.signal?.throwIfAborted()
    if (!row.trim()) continue
    const [device, pid = '', amount = ''] = csv(row, 3)
    if (device !== gpu || !/^\d+$/u.test(pid) || !/^\d+$/u.test(amount) || seen.has(pid)) continue
    seen.add(pid)
    const id = await readLease(pid)
    if (leaseId.test(id)) allocations[id] = (allocations[id] ?? 0) + Number(amount)
  }
  return validateSnapshot({ total_mib: integer(total), used_mib: integer(used), allocations_mib: allocations })
}

function readSocket(path: string, signal?: AbortSignal): Promise<Buffer> {
  if (Buffer.byteLength(path) > 107) return Promise.reject(new Error('GPU telemetry socket path exceeds limit'))
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, ...(signal ? { signal } : {}) })
    const chunks: Buffer[] = []
    let length = 0
    const timeout = setTimeout(() => { socket.destroy(new Error('GPU telemetry socket timed out')) }, socketTimeout)
    socket.once('close', () => { clearTimeout(timeout) })
    socket.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > maximumResponse) {
        socket.destroy(new Error('GPU telemetry response exceeds limit'))
        return
      }
      chunks.push(chunk)
    })
    socket.once('error', reject)
    socket.once('end', () => { resolve(Buffer.concat(chunks, length)) })
  })
}

export async function gpuSnapshot(directory: string, options?: ProbeOptions): Promise<Observation> {
  try {
    // Telemetry fields require JSON integer tokens.
    options?.signal?.throwIfAborted()
    const data = await readSocket(join(directory, 'telemetry.sock'), options?.signal)
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data),
      (_key, field: unknown, context?: { source?: string }) =>
        typeof field === 'number' && !/^-?\d+$/u.test(context?.source ?? '') ? NaN : field)
    const snapshot = validateSnapshot(value)
    return { memory: [snapshot.total_mib, snapshot.used_mib], allocations: snapshot.allocations_mib }
  } catch (error) {
    // Unavailable host attribution never gives optimistic credit.
    const values = await probe(['--id=0', '--query-gpu=memory.total,memory.used'], options)
    const [total, used] = csv(values, 2).map(integer)
    if (!validMemory(total, used) || used === undefined) throw new Error('Invalid GPU memory telemetry', { cause: error })
    return { memory: [total, used], allocations: null }
  }
}

function peerGone(client: Socket): boolean {
  // Node does not expose a public Socket fd. Check the pinned Node runtime's
  // Unix stream handle to distinguish a closed peer from a half-closing reader.
  const handle: unknown = '_handle' in client ? client._handle : undefined
  return client.destroyed || typeof handle !== 'object' || handle === null ||
    !('fd' in handle) || typeof handle.fd !== 'number' || handle.fd < 0 || linux.peerClosed(handle.fd)
}

export async function serveTelemetry(env: NodeJS.ProcessEnv): Promise<void> {
  if (env['LISTEN_PID'] !== String(process.pid) || env['LISTEN_FDS'] !== '1') {
    throw new Error('GPU telemetry requires its systemd user socket')
  }
  const pending = new Map<Socket, NodeJS.Timeout>()
  let active = false
  const pump = (): void => {
    if (active) return
    const next = pending.entries().next()
    if (next.done) return
    const [client, queued] = next.value
    pending.delete(client)
    clearTimeout(queued)
    if (peerGone(client)) { client.destroy(); pump(); return }
    active = true
    const stop = new AbortController()
    const timeout = setTimeout(() => { client.destroy() }, socketTimeout)
    client.once('close', () => { clearTimeout(timeout); stop.abort() })
    void (async () => {
      let value: Snapshot | { error: string }
      try {
        value = await hostGpuSnapshot(undefined, { signal: stop.signal })
      } catch (error) {
        value = { error: error instanceof Error ? error.message : String(error) }
      }
      if (peerGone(client)) {
        client.destroy()
      } else {
        client.end(JSON.stringify(value), () => { client.destroy() })
      }
      active = false
      pump()
    })()
  }
  const server = createServer({ allowHalfOpen: true }, client => {
    client.once('error', () => { client.destroy() })
    client.once('end', () => { if (peerGone(client)) client.destroy() })
    client.once('close', () => {
      clearTimeout(pending.get(client))
      pending.delete(client)
    })
    client.resume()
    pending.set(client, setTimeout(() => { client.destroy() }, 2000))
    pump()
  })
  // One probe and four pending sockets. Abandoned peers never accumulate work.
  server.maxConnections = 5
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.once('close', resolve)
    server.listen({ fd: 3 })
  })
}
