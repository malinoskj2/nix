import assert from 'node:assert/strict'
import { test } from 'node:test'
import { admissionReason, ATTRIBUTION_UNAVAILABLE, decodeStopReason, ENCODE_SESSION_MIB, encodeYieldReason } from './admission.ts'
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

test('games skip admission and later jobs wait behind them', () => {
  const holder = job('video', { mode: 'exclusive', vram_mib: null, state: 'running' })
  const queued = job('model', { created_ns: 1n })
  const game = job('game', { mode: 'exclusive', vram_mib: null, game: true, created_ns: 2n })
  assert.equal(reason(game, [holder, queued, game], 30000), null)
  assert.equal(reason(game, [game], 32768, null), null)
  game.state = 'running'
  const later = job('later', { created_ns: 3n })
  assert.match(reason(later, [game, later], 1000) ?? '', /exclusive workload/)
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

test('decoders stop only for attribution and their budget', () => {
  const decoder = job('decoder', { mode: 'decode', vram_mib: 1536, state: 'running' })
  assert.equal(decodeStopReason(decoder, { decoder: 900 }), null)
  assert.equal(decodeStopReason(decoder, {}), null)
  assert.equal(decodeStopReason(decoder, null), ATTRIBUTION_UNAVAILABLE)
  const waiting = job('waiting', { mode: 'decode', vram_mib: 1536 })
  assert.equal(reason(waiting, [waiting], 1000), ATTRIBUTION_UNAVAILABLE)
  assert.equal(reason(waiting, [waiting], 1000, {}), null)
  assert.match(decodeStopReason(decoder, { decoder: 2000 }) ?? '', /decode budget/)
})

function encoder(label: string, options: Partial<Job> = {}): Job {
  return job(label, { vram_mib: ENCODE_SESSION_MIB, encode: true, origin: 'sandbox-a', created_ns: 9n, ...options })
}

test("a game stream's encoder runs beside a game, ahead of the queue the game holds up", () => {
  const game = job('game', { mode: 'exclusive', vram_mib: null, game: true, state: 'running', created_ns: 1n })
  const queued = job('model', { created_ns: 2n })
  const encode = encoder('stream')
  assert.equal(reason(encode, [game, queued, encode], 12000, { game: 10000 }), null)
  assert.match(reason(queued, [game, queued, encode], 12000, { game: 10000 }) ?? '', /exclusive workload/)
})

test('an encoder never jumps an exclusive lease that is not a game, nor one beside a game', () => {
  const holder = job('model', { mode: 'exclusive', vram_mib: null, state: 'running', created_ns: 1n })
  const game = job('game', { mode: 'exclusive', vram_mib: null, game: true, state: 'running', created_ns: 2n })
  const encode = encoder('stream')
  assert.match(reason(encode, [holder, encode], 9000, { model: 8000 }) ?? '', /exclusive workload/)
  assert.match(reason(encode, [holder, game, encode], 9000, { model: 8000 }) ?? '', /exclusive workload/)
})

test('without a game an encoder queues and is accounted like any shared lease', () => {
  const queued = job('model', { created_ns: 1n })
  const encode = encoder('stream')
  assert.match(reason(encode, [queued, encode], 1000, {}) ?? '', /behind model/)
  assert.equal(reason(encode, [encode], 1000, {}), null)
  const big = job('big', { vram_mib: 28 * 1024, state: 'running' })
  assert.match(reason(encode, [big, encode], 1000, {}) ?? '', /insufficient/)
})

test('beside a game an encoder still needs the VRAM it reserves', () => {
  const game = job('game', { mode: 'exclusive', vram_mib: null, game: true, state: 'running' })
  const encode = encoder('stream')
  assert.match(reason(encode, [game, encode], 28 * 1024, { game: 28 * 1024 }) ?? '', /insufficient/)
})

test('one encoder per sandbox and two in all, and none without attribution', () => {
  const game = job('game', { mode: 'exclusive', vram_mib: null, game: true, state: 'running' })
  const held = encoder('held', { state: 'running' })
  const again = encoder('again')
  assert.match(reason(again, [game, held, again], 2000, {}) ?? '', /sandbox-a already holds/)
  const other = encoder('other', { origin: 'sandbox-b', state: 'running' })
  const third = encoder('third', { origin: 'sandbox-c' })
  assert.match(reason(third, [game, held, other, third], 3000, {}) ?? '', /2 game stream encoders/)
  assert.equal(reason(third, [game, other, third], 3000, {}), null)
  assert.equal(reason(third, [game, other, third], 3000, null), ATTRIBUTION_UNAVAILABLE)
})

test('a waiting encoder does not hold up the queue behind it', () => {
  const encode = encoder('stream', { created_ns: 1n })
  const later = job('later', { created_ns: 2n })
  assert.equal(reason(later, [encode, later], 1000, {}), null)
})

test('encoders stop over their budget', () => {
  const encode = encoder('stream', { state: 'running' })
  assert.equal(decodeStopReason(encode, { stream: 600 }), null)
  assert.match(decodeStopReason(encode, { stream: 1500 }) ?? '', /encode budget/)
})

function yields(encode: Job, jobs: Job[], used: number, allocations: Allocations): string | null {
  return encodeYieldReason(encode, jobs, [32768, used], { headroom: 4096, allocations })
}

test('an encoder outliving its game gives way to the exclusive request it alone holds up', () => {
  const game = job('game', { mode: 'exclusive', vram_mib: null, game: true, state: 'running', created_ns: 1n })
  const exclusive = job('model', { mode: 'exclusive', vram_mib: null, created_ns: 2n })
  const encode = encoder('stream', { state: 'running' })
  assert.equal(yields(encode, [game, exclusive, encode], 12000, { game: 10000, stream: 540 }), null)
  assert.match(yields(encode, [exclusive, encode], 2500, { stream: 540 }) ?? '', /model is waiting/)
  assert.equal(yields(encode, [encode], 2500, { stream: 540 }), null)
})

test('two encoders outliving their game both give way to the exclusive request they hold up', () => {
  const exclusive = job('model', { mode: 'exclusive', vram_mib: null, created_ns: 2n })
  const first = encoder('stream a', { state: 'running' })
  const second = encoder('stream b', { state: 'running', origin: 'sandbox-b' })
  const jobs = [exclusive, first, second]
  const allocations = { 'stream a': 540, 'stream b': 540 }
  assert.match(yields(first, jobs, 3000, allocations) ?? '', /model is waiting/)
  assert.match(yields(second, jobs, 3000, allocations) ?? '', /model is waiting/)
  assert.equal(reason(exclusive, [exclusive], 1920, {}), null)
})

test('an encoder keeps its lease when the queue waits on something else', () => {
  const exclusive = job('model', { mode: 'exclusive', vram_mib: null, created_ns: 2n })
  const shared = job('other', { state: 'running', vram_mib: 2048, created_ns: 1n })
  const encode = encoder('stream', { state: 'running' })
  assert.equal(yields(encode, [shared, exclusive, encode], 3000, { other: 1500, stream: 540 }), null)
  const fits = job('small', { vram_mib: 2048, created_ns: 2n })
  assert.equal(yields(encode, [fits, encode], 2500, { stream: 540 }), null)
})

test('an encoder gives way to a shared request its memory keeps out', () => {
  const big = job('big', { vram_mib: 27 * 1024 + 512, created_ns: 2n })
  const encode = encoder('stream', { state: 'running' })
  assert.match(reason(big, [big, encode], 1000, { stream: 540 }) ?? '', /insufficient/)
  assert.match(yields(encode, [big, encode], 1000, { stream: 540 }) ?? '', /big is waiting/)
})

test('only the encoders a shared request needs give way, oldest first and then by id', () => {
  const big = job('big', { vram_mib: 27 * 1024, created_ns: 2n })
  const orphan = encoder('stream a', { state: 'running' })
  const beside = encoder('stream b', { state: 'running', origin: 'sandbox-b' })
  const jobs = [big, beside, orphan]
  const allocations = { 'stream a': 540, 'stream b': 600 }
  assert.match(yields(orphan, jobs, 1500, allocations) ?? '', /big is waiting/)
  assert.equal(yields(beside, jobs, 1500, allocations), null)
  const older = encoder('stream c', { state: 'running', origin: 'sandbox-c', created_ns: 1n })
  assert.match(yields(older, [big, orphan, older], 1500, allocations) ?? '', /big is waiting/)
  assert.equal(yields(orphan, [big, orphan, older], 1500, allocations), null)
  const bigger = job('bigger', { vram_mib: 28 * 1024, created_ns: 2n })
  assert.match(yields(orphan, [bigger, orphan, beside], 1500, allocations) ?? '', /bigger is waiting/)
  assert.match(yields(beside, [bigger, orphan, beside], 1500, allocations) ?? '', /bigger is waiting/)
})

test('after giving way an encoder waits behind the request it let through', () => {
  const exclusive = job('model', { mode: 'exclusive', vram_mib: null, created_ns: 2n })
  const again = encoder('stream again', { created_ns: 3n })
  assert.match(reason(again, [exclusive, again], 2000, {}) ?? '', /behind model/)
  const running = job('model', { mode: 'exclusive', vram_mib: null, created_ns: 2n, state: 'running' })
  assert.match(reason(again, [running, again], 9000, { model: 7000 }) ?? '', /exclusive workload/)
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
