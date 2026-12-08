import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runVerification } from './verification.ts'

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'a3b-verification-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('reusing a successful output directory removes PASS before a failing preflight', async t => {
  const output = await directory(t)
  const operations = {
    preflight: async () => undefined, sample: async () => 'healthy',
    exercise: async () => undefined, cleanup: async () => undefined,
  }
  await runVerification(output, operations)
  await access(join(output, 'PASS'))
  await assert.rejects(runVerification(output, {
    ...operations, preflight: async () => { throw new Error('Preflight failed') },
  }), /Preflight failed/u)
  await assert.rejects(access(join(output, 'PASS')), { code: 'ENOENT' })
})

test('CLI clears an old marker even when the actual model preflight fails', async t => {
  const output = await directory(t)
  await writeFile(join(output, 'PASS'), 'stale')
  await writeFile(join(output, 'local-models'), `#!${process.execPath}\nprocess.exit(1)\n`, { mode: 0o700 })
  await assert.rejects(promisify(execFile)(process.execPath, [fileURLToPath(new URL('./verify.ts', import.meta.url)), output, 'unused-provider.json'], {
    env: { ...process.env, GPU_LEASE_ID: '', PATH: output },
  }), /local-models preflight/u)
  await assert.rejects(access(join(output, 'PASS')), { code: 'ENOENT' })
})

test('sampler failure aborts outstanding work and still cleans up without PASS', { timeout: 2000 }, async t => {
  const output = await directory(t)
  let samples = 0
  let cancelled = false
  let cleaned = false
  await assert.rejects(runVerification(output, {
    preflight: async () => undefined,
    sample: async () => { if (++samples === 2) throw new Error('Telemetry failed'); return 'healthy' },
    exercise: async (_context, signal) => {
      try { await delay(10000, undefined, { signal }) } finally { cancelled = signal.aborted }
    },
    cleanup: async () => { cleaned = true }, pollMs: 1,
  }), /Telemetry failed/u)
  assert(cancelled)
  assert(cleaned)
  await assert.rejects(access(join(output, 'PASS')), { code: 'ENOENT' })
})

test('cleanup failure leaves no success marker', async t => {
  const output = await directory(t)
  await assert.rejects(runVerification(output, {
    preflight: async () => undefined, sample: async () => 'healthy', exercise: async () => undefined,
    cleanup: async () => { throw new Error('Cleanup failed') },
  }), /Cleanup failed/u)
  await assert.rejects(access(join(output, 'PASS')), { code: 'ENOENT' })
})

for (const failure of [false, true]) {
  test(`PASS waits for cleanup and the in-flight telemetry sample (${failure ? 'failed' : 'healthy'})`, { timeout: 2000 }, async t => {
    const output = await directory(t)
    const began = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    let samples = 0
    let settled = false
    const run = runVerification(output, {
      preflight: async () => undefined,
      sample: async () => {
        if (++samples === 1) return 'healthy'
        began.resolve(undefined)
        await finish.promise
        settled = true
        if (failure) throw new Error('Late telemetry failure')
        return 'healthy'
      },
      exercise: async () => { await began.promise },
      cleanup: async () => {
        await assert.rejects(access(join(output, 'PASS')), { code: 'ENOENT' })
        assert(!settled)
        finish.resolve(undefined)
      }, pollMs: 1,
    })
    if (failure) {
      await assert.rejects(run, /Late telemetry failure/u)
      await assert.rejects(access(join(output, 'PASS')), { code: 'ENOENT' })
    } else {
      await run
      assert.match(await readFile(join(output, 'PASS'), 'utf8'), /passed/u)
    }
    assert(settled)
  })
}
