import { spawn } from 'node:child_process'
import type { FileHandle } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import {
  admissionReason, ATTRIBUTION_UNAVAILABLE, decodeStopReason, DECODE_MAX_SESSIONS,
  DECODE_SESSION_MIB, DECODE_UNAVAILABLE, ENCODE_SESSION_MIB, ENCODE_UNAVAILABLE, encodeYieldReason,
} from './admission.ts'
import type { Job } from './admission.ts'
import type { Decode, Encode, Reservation } from './arguments.ts'
import { LockBusy } from './leases.ts'
import type { LockOptions, Scheduler } from './leases.ts'
import { linux } from './linux.ts'
import { supervise } from './supervise.ts'
import { gpuSnapshot } from './telemetry.ts'

class AdmissionTimeout extends Error {}

async function admit(scheduler: Scheduler, job: Job, record: FileHandle, lock: LockOptions): Promise<void> {
  const program = job.mode === 'decode' ? 'gpu-decode' : job.encode ? 'gpu-encode' : 'gpu-run'
  let lastReason: string | null = null
  for (;;) {
    const reason = await scheduler.locked(async () => {
      const jobs = await scheduler.jobs(job.id)
      const snapshot = await gpuSnapshot(scheduler.directory, { signal: lock.signal }).catch((error: unknown) => ({
        error: `GPU telemetry unavailable: ${error instanceof Error ? error.message : String(error)}`,
      }))
      lock.signal?.throwIfAborted()
      if ('error' in snapshot) return snapshot.error
      const { memory, allocations } = snapshot
      const waiting = admissionReason(job, jobs, memory, { headroom: scheduler.headroom, allocations })
      if (waiting === null) {
        job.state = 'running'
        await scheduler.write(record, job)
      }
      return waiting
    }, lock)
    if (reason === null) return
    if (reason === ATTRIBUTION_UNAVAILABLE) throw new AdmissionTimeout(reason)
    if (reason !== lastReason) {
      process.stderr.write(`${program}: waiting: ${reason}\n`)
      lastReason = reason
    }
    if (lock.wait === false) throw new AdmissionTimeout(reason)
    await delay(500, undefined, lock.signal ? { signal: lock.signal } : undefined)
  }
}

async function reserve(scheduler: Scheduler, options: Parameters<Scheduler['enqueue']>[0], timeout?: number) {
  if (options.game) return scheduler.enqueue(options)
  const controller = new AbortController()
  const { signal } = controller
  const lock = { signal, wait: timeout !== 0 }
  let timer: NodeJS.Timeout | undefined
  if (timeout !== undefined && timeout > 0) {
    const deadline = performance.now() + timeout * 1000
    const expire = (): void => {
      const left = deadline - performance.now()
      if (left <= 0) controller.abort(new AdmissionTimeout('Admission deadline expired'))
      else timer = setTimeout(expire, Math.min(2147483647, Math.ceil(left))).unref()
    }
    expire()
  }
  let record: FileHandle | undefined
  try {
    const reservation = await scheduler.enqueue(options, lock)
    record = reservation.record
    await admit(scheduler, reservation.job, record, lock)
    signal.throwIfAborted()
    return reservation
  } catch (error) {
    await record?.close()
    if (signal.aborted || error instanceof LockBusy) {
      throw new AdmissionTimeout(error instanceof LockBusy ? error.message : 'Admission deadline expired', { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// Staging runs on the host while the request waits; a refused or failed request only costs the SSD copy.
async function requestModels(models: readonly string[]): Promise<void> {
  if (models.length === 0) return
  await new Promise<void>(accept => {
    const child = spawn('local-models', ['stage', ...models], { stdio: ['ignore', 2, 'inherit'], timeout: 15000 })
    child.once('error', error => {
      process.stderr.write(`gpu-run: could not ask for model staging: ${error.message}\n`)
      accept()
    })
    child.once('exit', () => { accept() })
  })
}

export async function run(scheduler: Scheduler, args: Reservation, cli: string): Promise<number> {
  if (process.env['GPU_LEASE_ID']) {
    throw new Error('Already inside a GPU reservation; run the workload directly instead of nesting gpu-run')
  }
  if (args.background || args.daemonReadyFd !== undefined) {
    const { launchBackground, runBackground } = await import('./background.ts')
    return args.background ? launchBackground(args, cli) : runBackground(scheduler, args, cli)
  }
  const mode = args.exclusive ? 'exclusive' : 'shared'
  await requestModels(args.models)
  const { job, record } = await reserve(scheduler, {
    mode, vram_mib: args.vram, label: args.label, game: args.action === 'game',
  }, args.timeout).catch((error: unknown) => {
    if (error instanceof AdmissionTimeout) {
      throw new AdmissionTimeout('Timed out waiting for a GPU reservation', { cause: error })
    }
    throw error
  })
  try {
    process.stderr.write(`gpu-run: granted ${mode} reservation for ${args.label}\n`)
    const { code } = await supervise({ command: args.command, fd: record.fd, lease: job.id, killAfter: args.killAfter })
    return code
  } finally {
    // Stale records are reaped under the global mutex.
    await record.close()
  }
}

export async function decode(scheduler: Scheduler, args: Decode): Promise<number> {
  if (process.env['GPU_LEASE_ID']) {
    const inherited = process.env['GPU_DECODE_INHERITED_FDS'] ?? ''
    delete process.env['GPU_DECODE_INHERITED_FDS']
    const fds = inherited.match(/\d+/gu)?.map(Number) ?? []
    return linux.execPath(args.command, [0, 1, 2, ...fds])
  }
  if (args.sessions < 1 || args.sessions > DECODE_MAX_SESSIONS) {
    throw new Error(`--sessions must be 1 to ${DECODE_MAX_SESSIONS}; use gpu-run --vram for more`)
  }
  const reservation = await reserve(scheduler, {
    mode: 'decode', vram_mib: DECODE_SESSION_MIB * args.sessions, label: args.label, game: false,
  }, args.timeout).catch((error: unknown) => {
    if (!(error instanceof AdmissionTimeout)) throw error
    process.stderr.write(`gpu-decode: GPU unavailable for decoding (${error.message}); decode on the CPU\n`)
    return null
  })
  if (!reservation) return DECODE_UNAVAILABLE
  const { job, record } = reservation
  try {
    const { code, stopped } = await supervise({
      command: args.command, fd: record.fd, lease: job.id, killAfter: 10,
      watch: async options => {
        const snapshot = await gpuSnapshot(scheduler.directory, options).catch(() => null)
        return decodeStopReason(job, snapshot?.allocations ?? null)
      },
    })
    if (stopped) {
      process.stderr.write(`gpu-decode: stopped: ${stopped}; decode on the CPU or retry later\n`)
      return DECODE_UNAVAILABLE
    }
    return code
  } finally {
    await record.close()
  }
}

export async function encode(scheduler: Scheduler, args: Encode): Promise<number> {
  if (process.env['GPU_LEASE_ID']) {
    throw new Error('Already inside a GPU reservation; the game stream encoder takes its own lease')
  }
  const program = process.env['GPU_ENCODE_PROGRAM']
  if (!program) throw new Error('gpu-encode has no game-stream program configured')
  const reservation = await reserve(scheduler, {
    mode: 'shared', vram_mib: ENCODE_SESSION_MIB, label: args.label, game: false, encode: true,
  }, args.timeout).catch((error: unknown) => {
    if (!(error instanceof AdmissionTimeout)) throw error
    process.stderr.write(`gpu-encode: GPU unavailable for encoding (${error.message}); encode on the CPU\n`)
    return null
  })
  if (!reservation) return ENCODE_UNAVAILABLE
  const { job, record } = reservation
  try {
    process.stderr.write(`gpu-encode: granted ${ENCODE_SESSION_MIB} MiB encode reservation for ${args.label}\n`)
    const { code, stopped } = await supervise({
      command: [program, 'encode', args.settings], fd: record.fd, lease: job.id, killAfter: 5,
      watch: async options => {
        const snapshot = await gpuSnapshot(scheduler.directory, options).catch(() => null)
        const overBudget = decodeStopReason(job, snapshot?.allocations ?? null)
        if (overBudget || !snapshot) return overBudget
        const jobs = await scheduler.locked(() => scheduler.jobs(job.id), { signal: options.signal, wait: false })
          .catch(() => null)
        if (!jobs) return null
        return encodeYieldReason(job, jobs, snapshot.memory, { headroom: scheduler.headroom, allocations: snapshot.allocations })
      },
    })
    if (stopped) {
      process.stderr.write(`gpu-encode: stopped: ${stopped}; encode on the CPU\n`)
      return ENCODE_UNAVAILABLE
    }
    return code
  } finally {
    await record.close()
  }
}
