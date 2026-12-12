export type Mode = 'shared' | 'exclusive' | 'decode'

export interface Job {
  id: string
  label: string
  origin: string
  pid: number
  mode: Mode
  vram_mib: number | null
  game: boolean
  // A game stream's encoder: a shared lease that older readers account as one.
  encode?: boolean
  created_ns: bigint
  state: 'waiting' | 'running'
}

export type Allocations = Readonly<Record<string, number>>
export type GpuMemory = readonly [total: number, used: number]

export const DECODE_SESSION_MIB = 1536
export const DECODE_MAX_SESSIONS = 2
export const DECODE_UNAVAILABLE = 75
export const ATTRIBUTION_UNAVAILABLE = 'per-process GPU attribution is unavailable, so the decode budget cannot be enforced'
// One NVENC session's CUDA context and surfaces measured about 540 MiB at 1280x800 and 1920x1080.
export const ENCODE_SESSION_MIB = 1024
export const ENCODE_MAX_LEASES = 2
export const ENCODE_UNAVAILABLE = 75

export function compareQueueOrder(left: Job, right: Job): number {
  return Number(left.created_ns - right.created_ns)
}

export function admissionReason(
  job: Job, jobs: readonly Job[], [total, used]: GpuMemory,
  { headroom, allocations }: { headroom: number, allocations: Allocations | null },
): string | null {
  if (job.game) return null
  const capacity = total - headroom
  const requested = job.mode === 'exclusive' ? capacity : (job.vram_mib ?? 0)
  if (requested > capacity || capacity <= 0) {
    throw new Error(`Reservation exceeds usable VRAM (${Math.max(0, capacity)} MiB after desktop headroom)`)
  }
  if ((job.mode === 'decode' || job.encode) && allocations === null) return ATTRIBUTION_UNAVAILABLE

  const active = jobs.filter(item => item.state === 'running')
  const exclusive = active.filter(item => item.mode === 'exclusive')
  // A game never waits, so its stream's encoder may run beside it, ahead of a queue the game holds up anyway.
  const besideGame = job.encode === true && exclusive.length > 0 && exclusive.every(item => item.game)
  if (job.encode) {
    const encoders = jobs.filter(item => item.encode && item.id !== job.id)
    if (encoders.some(item => item.origin === job.origin)) return `${job.origin} already holds a game stream encoder`
    if (encoders.length >= ENCODE_MAX_LEASES) return `${ENCODE_MAX_LEASES} game stream encoders already hold the GPU`
  }
  const first = jobs.filter(item => item.state === 'waiting' && !item.encode).sort((left, right) =>
    compareQueueOrder(left, right) || left.id.localeCompare(right.id))[0]
  if (!besideGame && first && first.id !== job.id) return `behind ${first.label} in the queue`
  if (!besideGame && exclusive.length) return 'an exclusive workload holds the GPU'
  if (job.mode === 'exclusive') {
    if (active.length) return 'waiting for active shared workloads to finish and unload'
    if (used > headroom) {
      return `${used} MiB still in use; exclusive admission needs at most ${headroom} MiB in use`
    }
    return null
  }

  // Credit only active leases and charge both unused reservations and overruns.
  let reserved = 0
  let managed = 0
  let peaks = 0
  for (const item of active) {
    const budget = item.vram_mib ?? 0
    const allocated = allocations?.[item.id] ?? 0
    reserved += budget
    managed += allocated
    peaks += Math.max(budget, allocated)
  }
  const unmanaged = Math.max(headroom, used - managed)
  if (unmanaged + peaks + requested > total) {
    return `insufficient VRAM (${used} MiB measured, ${managed} MiB attributed, ${reserved} MiB reserved, ${unmanaged} MiB outside leases/headroom)`
  }
  return null
}

export function decodeStopReason(job: Job, allocations: Allocations | null): string | null {
  if (allocations === null) return ATTRIBUTION_UNAVAILABLE
  const used = allocations[job.id] ?? 0
  if (used > (job.vram_mib ?? 0)) {
    return job.encode
      ? `the encoder holds ${used} MiB, over the ${job.vram_mib} MiB encode budget`
      : `the decoders hold ${used} MiB, over the ${job.vram_mib} MiB decode budget; use gpu-run --vram instead`
  }
  return null
}

// An encoder admitted beside a game outlives it. Once the request heading the queue waits on the running
// encoders alone, counting the memory they hold, the encoder gives way and its stream falls back to the CPU.
export function encodeYieldReason(
  job: Job, jobs: readonly Job[], [total, used]: GpuMemory,
  options: { headroom: number, allocations: Allocations | null },
): string | null {
  const head = jobs.filter(item => item.state === 'waiting' && !item.encode).sort((left, right) =>
    compareQueueOrder(left, right) || left.id.localeCompare(right.id))[0]
  if (!head) return null
  // Encoders give way oldest first, then by id, until the head fits. The order ignores live allocations, which
  // each encoder samples on its own, so every encoder computes the same order and they never each wait for the
  // other; none gives way when the ones ahead of it free enough.
  const allocated = (item: Job) => options.allocations?.[item.id] ?? 0
  const encoders = jobs.filter(item => item.encode && item.state === 'running')
    .sort((left, right) => compareQueueOrder(left, right) || left.id.localeCompare(right.id))
  const position = encoders.findIndex(item => item.id === job.id)
  if (position < 0) return null
  try {
    if (admissionReason(head, jobs, [total, used], options) === null) return null
    let freed = 0
    for (const [index, encoder] of encoders.entries()) {
      freed += allocated(encoder)
      const yielding = new Set(encoders.slice(0, index + 1))
      const others = jobs.filter(item => !yielding.has(item))
      if (admissionReason(head, others, [total, used - freed], options) === null) {
        return position <= index ? `${head.label} is waiting for the GPU the encoder holds` : null
      }
    }
  } catch {
    return null
  }
  return null
}
