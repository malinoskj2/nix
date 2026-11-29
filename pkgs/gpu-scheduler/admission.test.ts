import assert from 'node:assert/strict'
import { test } from 'node:test'
import { admissionReason, ATTRIBUTION_UNAVAILABLE, decodeStopReason } from './admission.ts'
import type { Allocations, Job } from './admission.ts'
import { memorySize } from './arguments.ts'
import { validateSnapshot } from './telemetry.ts'

function job(label: string, options: Partial<Job> = {}): Job {
  return {
    id: label, label, pid: 1, origin: 'host', mode: 'shared', vram_mib: 4096,
    state: 'waiting', game: false, created_ns: 1n, ...options,
  }
}

function reason(queued: Job, jobs: Job[], used: number, allocations: Allocations | null = null): string | null {
  return admissionReason(queued, jobs, [32768, used], { headroom: 4096, allocations })
}

test('accounts for grants not yet allocated', () => {
  const active = job('first', { vram_mib: 20000, state: 'running' })
  const second = job('second', { vram_mib: 10000 })
  assert.match(reason(second, [active, second], 1000) ?? '', /insufficient/)
  second.vram_mib = 4096
  assert.equal(reason(second, [active, second], 1000), null)
})

test('counts unmanaged memory', () => {
  const queued = job('new', { vram_mib: 8000 })
  assert.match(reason(queued, [queued], 26000) ?? '', /insufficient/)
})

test('unallocated grants cannot overlap unmanaged memory', () => {
  const active = job('first', { state: 'running' })
  const second = job('second')
  assert.match(reason(second, [active, second], 26000) ?? '', /insufficient/)
})

test('counts a loaded model once while retaining inference capacity', () => {
  const active = job('model', { vram_mib: 24 * 1024, state: 'running' })
  const small = job('small', { vram_mib: 2 * 1024 })
  const allocations = { model: 20 * 1024 }
  assert.equal(reason(small, [active, small], 21 * 1024, allocations), null)
  small.vram_mib = 5 * 1024
  assert.match(reason(small, [active, small], 21 * 1024, allocations) ?? '', /insufficient/)
})

test('counts over-budget usage and unmanaged memory', () => {
  const active = job('model', { vram_mib: 20 * 1024, state: 'running' })
  const small = job('small', { vram_mib: 4 * 1024 })
  assert.match(reason(small, [active, small], 27 * 1024, { model: 26 * 1024 }) ?? '', /insufficient/)
  assert.match(reason(small, [active, small], 29 * 1024, { model: 20 * 1024 }) ?? '', /insufficient/)
})

test('unknown leases do not credit unmanaged memory', () => {
  const active = job('model', { state: 'running' })
  const small = job('small')
  assert.match(reason(small, [active, small], 26000, { retired: 20000 }) ?? '', /insufficient/)
})

test('exclusive reservations wait for leases and resident memory', () => {
  const exclusive = job('video', { mode: 'exclusive' })
  const active = job('small', { state: 'running' })
  assert.match(reason(exclusive, [active, exclusive], 1000) ?? '', /active shared/)
  assert.match(reason(exclusive, [exclusive], 8000) ?? '', /still in use/)
  assert.equal(reason(exclusive, [exclusive], 1000), null)
})

test('games prevent new model admissions', () => {
  const model = job('model')
  const game = job('game', { mode: 'exclusive', game: true, created_ns: 2n })
  assert.match(reason(model, [model, game], 1000) ?? '', /behind game/)
  assert.equal(reason(game, [model, game], 1000), null)
})

test('FIFO prevents small jobs starving an exclusive reservation', () => {
  const exclusive = job('video', { mode: 'exclusive', created_ns: 1780000000000000001n })
  const small = job('small', { created_ns: 1780000000000000002n })
  assert.match(reason(small, [exclusive, small], 1000) ?? '', /behind video/)
})

test('rejects oversized reservations', () => {
  const huge = job('huge', { vram_mib: 32000 })
  assert.throws(() => reason(huge, [huge], 1000), /exceeds usable VRAM/)
})

test('decoders yield to games and their budget', () => {
  const decoder = job('decoder', { mode: 'decode', vram_mib: 1536, state: 'running' })
  assert.equal(decodeStopReason(decoder, [decoder], { decoder: 900 }), null)
  assert.equal(decodeStopReason(decoder, [decoder], {}), null)
  assert.equal(decodeStopReason(decoder, [decoder], null), ATTRIBUTION_UNAVAILABLE)
  const waiting = job('waiting', { mode: 'decode', vram_mib: 1536 })
  assert.equal(reason(waiting, [waiting], 1000), ATTRIBUTION_UNAVAILABLE)
  assert.equal(reason(waiting, [waiting], 1000, {}), null)
  assert.match(decodeStopReason(decoder, [decoder], { decoder: 2000 }) ?? '', /decode budget/)
  const game = job('game', { mode: 'exclusive', game: true, vram_mib: null })
  assert.match(decodeStopReason(decoder, [decoder, game], {}) ?? '', /game/)
  const video = job('video', { mode: 'exclusive', vram_mib: null })
  assert.equal(decodeStopReason(decoder, [decoder, video], {}), null)
})

test('parses memory units', () => {
  assert.equal(memorySize('1.5GiB'), 1536)
  assert.equal(memorySize('1MiB'), 1)
})

test('invalid snapshots cannot credit unobserved memory', () => {
  const lease = 'a'.repeat(32)
  for (const allocations of [{ [lease]: 1001 }, { [lease]: -1 }, { invalid: 1 }]) {
    assert.throws(() => validateSnapshot({ total_mib: 32768, used_mib: 1000, allocations_mib: allocations }))
  }
})
