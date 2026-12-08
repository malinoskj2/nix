import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

interface Verification<Context> {
  readonly preflight: (signal: AbortSignal) => Promise<Context>
  readonly sample: (signal: AbortSignal) => Promise<string>
  readonly exercise: (context: Context, signal: AbortSignal) => Promise<void>
  readonly cleanup: (context: Context) => Promise<void>
  readonly pollMs?: number
}

export async function runVerification<Context>(directory: string, operations: Verification<Context>): Promise<void> {
  await mkdir(directory, { recursive: true })
  await rm(join(directory, 'PASS'), { force: true })
  const work = new AbortController()
  const context = await operations.preflight(work.signal)
  const sample = async (): Promise<void> => {
    const status = await operations.sample(work.signal)
    await appendFile(join(directory, 'gpu-samples.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), status })}\n`)
  }
  await sample()
  const tick = new AbortController()
  let active = true
  const sampling = (async () => {
    while (active) {
      await delay(operations.pollMs ?? 1000, undefined, { signal: tick.signal }).catch((error: unknown) => {
        if (!tick.signal.aborted) throw error
      })
      if (active) await sample()
    }
  })()
  void sampling.catch((error: unknown) => { work.abort(error) })
  try {
    try {
      await operations.exercise(context, work.signal)
      work.signal.throwIfAborted()
    } finally {
      await operations.cleanup(context)
    }
  } finally {
    active = false
    tick.abort()
    await sampling
  }
  await writeFile(join(directory, 'PASS'), 'Both aliases, alternating modes, OpenCode file tools, manual unload/reload, and 900-second idle unload/reload passed.\n', { flag: 'wx' })
}
