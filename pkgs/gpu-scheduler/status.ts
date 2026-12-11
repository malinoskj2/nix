import { admissionReason, compareQueueOrder } from './admission.ts'
import type { Job } from './admission.ts'
import { leaseJson } from './leases.ts'
import type { Scheduler } from './leases.ts'
import { gpuSnapshot } from './telemetry.ts'
import type { Observation } from './telemetry.ts'

type StatusJob = Job & { allocated_mib?: number, reason?: string | null }

function waitReason(job: Job, jobs: Job[], snapshot: Observation, headroom: number): string | null {
  try {
    return admissionReason(job, jobs, snapshot.memory, { headroom, allocations: snapshot.allocations })
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function describeJobs(jobs: StatusJob[], snapshot: Observation | Error, headroom: number) {
  if (snapshot instanceof Error) {
    for (const job of jobs) {
      if (job.state === 'waiting') job.reason = 'GPU telemetry unavailable'
    }
    return { memory: null, telemetry_error: snapshot.message, jobs }
  }
  const { memory, allocations } = snapshot
  let attributed = 0
  for (const job of jobs) {
    job.allocated_mib = allocations?.[job.id] ?? 0
    if (job.state === 'running') attributed += job.allocated_mib
    else job.reason = waitReason(job, jobs, snapshot, headroom)
  }
  return {
    memory: {
      total_mib: memory[0], used_mib: memory[1], headroom_mib: headroom,
      attributed_mib: attributed, attribution_available: allocations !== null,
    },
    telemetry_error: null,
    jobs,
  }
}

function formatJob(job: StatusJob): string[] {
  const budget = job.mode === 'exclusive' ? 'exclusive' : `${job.mode === 'decode' ? 'decode ' : job.encode ? 'encode ' : ''}${job.vram_mib} MiB`
  const lines = [`${job.state.padEnd(7)} ${job.id.slice(0, 8)} ${budget.padEnd(12)} ${job.label} (${job.origin}, PID ${job.pid})`]
  if (job.allocated_mib) lines.push(`        ${job.allocated_mib} MiB attributed to this lease`)
  if (job.reason) lines.push(`        ${job.reason}`)
  return lines
}

export async function status(scheduler: Scheduler, json: boolean): Promise<void> {
  const { memory, telemetry_error: telemetryError, jobs } = await scheduler.locked(async () => {
    const jobs = await scheduler.jobs()
    const snapshot = await gpuSnapshot(scheduler.directory).catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error)))
    return describeJobs(jobs, snapshot, scheduler.headroom)
  })

  if (json) {
    process.stdout.write(`${leaseJson({ memory, telemetry_error: telemetryError, jobs }, 2)}\n`)
    return
  }
  const lines = []
  if (memory) {
    lines.push(`GPU 0: ${memory.used_mib}/${memory.total_mib} MiB in use; ${scheduler.headroom} MiB desktop headroom`)
    if (!memory.attribution_available) lines.push('Host attribution unavailable; using conservative aggregate accounting.')
  } else {
    lines.push(`GPU telemetry unavailable: ${telemetryError}`)
  }
  jobs.sort((left, right) => Number(right.state === 'running') - Number(left.state === 'running') ||
    compareQueueOrder(left, right))
  for (const job of jobs) lines.push(...formatJob(job))
  if (!jobs.length) lines.push('No active or queued reservations.')
  process.stdout.write(`${lines.join('\n')}\n`)
}
