import assert from 'node:assert/strict'
import { readFile, mkdtemp, mkdir, writeFile, readdir, rm, chmod, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { emptyState, evaluate, parseLease, parseState } from './watch.ts'
import type { Activity, Observation, State } from './watch.ts'
import { boundedRead, execute, observe, processActivity } from './observe.ts'

const rawLease: unknown = JSON.parse(await readFile(new URL('./fixtures/running-lease.json', import.meta.url), 'utf8'))
const lease = parseLease(rawLease)
const captured: unknown = JSON.parse(await readFile(new URL('./fixtures/process.json', import.meta.url), 'utf8'))
assert.ok(typeof captured === 'object' && captured !== null && 'stat' in captured && typeof captured.stat === 'string' &&
  'io' in captured && typeof captured.io === 'string')
const capturedStat = captured.stat
const capturedIo = captured.io
const activity = processActivity(capturedStat, capturedIo)
const tick = 15 * 60_000
const beginning = Date.UTC(2026, 11, 8, 10)

function sample(current: Activity | null = activity): Observation {
  return { leases: [lease], activity: current ? { [lease.id]: current } : {}, gpuBusy: false, issues: [] }
}

function replay(observation: Observation, count: number, prior: State = emptyState) {
  let result = evaluate(observation, prior, beginning)
  for (let index = 1; index < count; index += 1) result = evaluate(observation, result.state, beginning + index * tick)
  return result
}

await test('idle and a queued lease stay quiet beyond the inactivity threshold', () => {
  assert.deepEqual(replay({ ...sample(), leases: [], activity: {} }, 10).anomalies, [])
  const queued = replay({ ...sample(), leases: [{ ...lease, state: 'waiting' }] }, 10)
  assert.match(queued.lines.join('\n'), /queued/u)
  assert.deepEqual(queued.anomalies, [])
})

await test('slow storage progress remains loading, never inference success', () => {
  let state = emptyState
  for (let index = 0; index < 12; index += 1) {
    const result = evaluate(sample({ ...activity, read: index * 4096 }), state, beginning + index * tick)
    assert.deepEqual(result.anomalies, [])
    if (index > 0) assert.match(result.lines.join('\n'), /storage progressing; inference unverified/u)
    state = result.state
  }
  const logProgress = evaluate(sample({ ...activity, read: 11 * 4096, loading: 'new-storage-progress-digest' }), state, beginning + 12 * tick)
  assert.match(logProgress.lines.join('\n'), /storage progressing/u)
})

await test('unchanged captured counters require an hour of continuous inactivity, then deduplicate for six hours', () => {
  assert.deepEqual(replay(sample(), 5).anomalies, [])
  const stale = replay(sample(), 6)
  assert.equal(stale.anomalies.length, 1)
  assert.match(stale.anomalies[0] ?? '', /possible stall or idle resident service/u)
  const alerts = Object.fromEntries(stale.keys.map(key => [key, beginning + 5 * tick]))
  let state = { ...stale.state, alerts }
  for (let index = 6; index < 29; index += 1) {
    const result = evaluate(sample(), state, beginning + index * tick)
    assert.deepEqual(result.anomalies, [])
    state = result.state
  }
  assert.equal(evaluate(sample(), state, beginning + 29 * tick).anomalies.length, 1)
})

await test('missing workload, games, GPU activity, process restart and observation gaps stay distinct', () => {
  assert.equal(replay(sample(null), 5).anomalies.length, 1)
  assert.deepEqual(replay({ ...sample(), gpuBusy: true }, 8).anomalies, [])
  assert.deepEqual(replay({ ...sample(), leases: [{ ...lease, game: true }] }, 8).anomalies, [])
  const previous = replay(sample(), 5).state
  assert.deepEqual(evaluate(sample({ ...activity, identity: 'restarted' }), previous, beginning + 5 * tick).anomalies, [])
  assert.deepEqual(evaluate(sample(), previous, beginning + 8 * tick).anomalies, [])
  assert.deepEqual(evaluate(sample(), previous, beginning - tick).anomalies, [])
})

await test('unavailable telemetry produces an observation alert, never a stall claim', () => {
  const result = replay({ ...sample(), issues: ['permission denied'], gpuBusy: null }, 3)
  assert.equal(result.anomalies.length, 1)
  assert.match(result.anomalies[0] ?? '', /cannot establish health/u)
  assert.doesNotMatch(result.anomalies.join('\n'), /possible stall/u)
  assert.throws(() => parseLease({ id: '../bad' }))
  assert.throws(() => parseState({ at: 1, history: [], alerts: { broken: 'yesterday' } }))
  const obsolete = { ...emptyState, alerts: { retired: beginning } }
  assert.deepEqual(evaluate(sample(), obsolete, beginning).state.alerts, {})
})

await test('read-only adapter replays captured lease and proc files and bounds reads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gpu-watch-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const scheduler = join(root, 'scheduler')
  const proc = join(root, 'proc')
  const pid = join(proc, '1234')
  await mkdir(scheduler)
  await mkdir(join(pid, 'fd'), { recursive: true })
  await writeFile(join(scheduler, `${lease.id}.json`), JSON.stringify(rawLease))
  await writeFile(join(pid, 'environ'), `UNRELATED=secret\0GPU_LEASE_ID=${lease.id}\0`)
  await writeFile(join(pid, 'stat'), capturedStat)
  await writeFile(join(pid, 'io'), capturedIo)
  await writeFile(join(pid, 'fd/2'), 'private log\nlocal-models: test in page cache or read: 4 GiB of 160 GiB (estimate)\n')
  const result = await observe(scheduler, proc)
  assert.deepEqual(result.leases, [lease])
  assert.equal(result.activity[lease.id]?.cpu, activity.cpu)
  assert.equal(result.activity[lease.id]?.loading.length, 64)
  assert.deepEqual(await readdir(scheduler), [`${lease.id}.json`])
  assert.equal(await boundedRead(join(scheduler, `${lease.id}.json`)), JSON.stringify(rawLease))
  assert.throws(() => processActivity('broken', 'broken'))
  await assert.rejects(boundedRead(join(pid, 'environ'), 1), /exceeds byte limit/u)
  await writeFile(join(scheduler, `${lease.id}.json`), '{partial')
  assert.match((await observe(scheduler, proc)).issues.join('\n'), /unreadable or changing/u)
})

async function serviceEnvironment(root: string, scheduler: string) {
  const cli = join(root, 'orca.cjs')
  await writeFile(cli, `#!${process.execPath}
const assert = require('node:assert/strict')
const fs = require('node:fs')
const args = process.argv.slice(2)
const roster = JSON.parse(process.env.ROSTER_JSON ?? '{"ok":true,"result":{"unreachable":[],"bots":[{"id":"tohru-id","name":"Tohru"}]}}')
if (args[0] === 'orchestration') throw new Error('no_active_sender_terminal')
if (args[1] === 'list') {
  assert.deepEqual(args, ['bot', 'list', '--json'])
  console.log(JSON.stringify(roster))
} else {
  const text = args[args.indexOf('--text') + 1]
  const request = args[args.indexOf('--request-id') + 1]
  assert.match(request, /^\\d{13}-[a-f0-9]{32}$/)
  const remote = process.env.PAIRED === '1'
  assert.deepEqual(args, ['bot', 'send', ...remote ? ['--environment', 'peer'] : [],
    '--bot', remote ? 'manager-id' : 'tohru-id', '--chat', 'new', '--text', text, '--request-id', request, '--json'])
  if (process.env.FAIL_ORCA === '1') throw new Error('delivery refused')
  fs.appendFileSync(${JSON.stringify(join(root, 'sends'))}, JSON.stringify(text) + '\\n')
  console.log(process.env.RECEIPT ?? '{"ok":true,"result":{"sessionId":"chat","clientMessageId":"message"}}')
}
`, { mode: 0o700 })
  return { STATE_DIRECTORY: root, GPU_SCHEDULER_DIR: scheduler, ORCA_CLI_COMMAND: cli, PATH: root }
}

await test('real entry point dry-run never writes or notifies; successful delivery deduplicates; failed delivery retries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gpu-watch-cli-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const sends = join(root, 'sends')
  const stateFile = join(root, 'state.json')
  const now = Date.now()
  const state: State = { at: now - 60_000, history: [{ id: 'monitor', phase: 'observation unavailable', since: now - 60 * 60_000, activity: null }], alerts: {} }
  await writeFile(stateFile, JSON.stringify(state))
  const env = await serviceEnvironment(root, join(root, 'absent'))
  const entry = new URL('./main.ts', import.meta.url).pathname
  await execute(process.execPath, [entry, '--dry-run'], { env })
  assert.equal(await readFile(stateFile, 'utf8'), JSON.stringify(state))
  await assert.rejects(readFile(sends))
  for (const result of [
    { unreachable: ['paired server'], bots: [{ id: 'tohru-id', name: 'Tohru' }] },
    { unreachable: [], bots: [{ id: 'tohru-id', name: 'Tohru', paused: true }] },
    { unreachable: [], bots: [{ id: 'one', name: 'Tohru' }, { id: 'two', name: 'Tohru' }] },
  ]) {
    await assert.rejects(execute(process.execPath, [entry], { env: { ...env, ROSTER_JSON: JSON.stringify({ ok: true, result }) } }))
    await assert.rejects(readFile(sends))
  }
  for (const receipt of ['{"ok":false}', '{"ok":true,"result":{}}']) {
    await assert.rejects(execute(process.execPath, [entry], { env: { ...env, RECEIPT: receipt } }), /Notification delivery failed/u)
  }
  const failedState: unknown = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.deepEqual(parseState(failedState).alerts, {})
  await execute(process.execPath, [entry], { env })
  await execute(process.execPath, [entry], { env })
  const messages = (await readFile(sends, 'utf8')).trim().split('\n')
  assert.equal(messages.length, 3)
  assert.match(messages[2] ?? '', /cannot establish health/u)
  assert.doesNotMatch(messages[2] ?? '', /absent/u)
  await assert.rejects(execute(process.execPath, [entry], { env: { ...env, AGENT_SANDBOX_INSTANCE: 'sandbox-test' } }))
})

await test('socket-backed child stderr preserves valid CPU and I/O observations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gpu-watch-socket-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeFile(join(root, `${lease.id}.json`), JSON.stringify(rawLease))
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
    env: { ...process.env, GPU_LEASE_ID: lease.id }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => { const exited = once(child, 'exit'); child.kill(); await exited })
  await once(child.stdout, 'data')
  assert.ok(child.pid !== undefined)
  assert.equal((await stat(`/proc/${child.pid}/fd/2`)).isSocket(), true)
  const result = await observe(root)
  assert.ok(result.activity[lease.id], 'socket stderr must not discard process counters')
  assert.ok(!result.issues.includes(`process ${child.pid}: observation unavailable`))
})

await test('protected same-UID environ does not disable visible lease inactivity detection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gpu-watch-protected-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const scheduler = join(root, 'scheduler')
  const proc = join(root, 'proc/1234')
  await mkdir(scheduler)
  await mkdir(proc, { recursive: true })
  await writeFile(join(scheduler, `${lease.id}.json`), JSON.stringify(rawLease))
  await writeFile(join(proc, 'environ'), 'private', { mode: 0 })
  await assert.rejects(boundedRead(join(proc, 'environ')), { code: 'EACCES' })
  const observation = await observe(scheduler, join(root, 'proc'))
  assert.ok(!observation.issues.includes('process 1234: observation unavailable'))
  const result = replay({ ...observation, gpuBusy: false, issues: observation.issues.filter(issue => !issue.startsWith('GPU probe')) }, 5)
  assert.match(result.anomalies.join('\n'), /no visible workload for at least 60 minutes/u)
})

await test('long lease labels stay in the journal while the alert keeps ID, reason and duration', () => {
  const result = replay({ ...sample(null), leases: [{ ...lease, label: 'x'.repeat(4096) }] }, 5)
  const summary = result.anomalies[0] ?? ''
  assert.ok(summary.length <= 1024)
  assert.ok(summary.includes(lease.id))
  assert.match(result.lines.join('\n'), /x{128}…/u)
  assert.doesNotMatch(summary, /xxxxxxxx/u)
  assert.match(summary, /no visible workload for at least 60 minutes/u)
})

await test('independent failure reporting bypasses bad watch state, cools down, and falls back to desktop when Orca fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gpu-watch-failure-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const desktop = join(root, 'notify.cjs')
  const sends = join(root, 'sends')
  await writeFile(desktop, `#!${process.execPath}\nif(process.env.FAIL_DESKTOP==='1') process.exit(1); require('node:fs').appendFileSync(${JSON.stringify(sends)},'desktop\\n');\n`)
  await chmod(desktop, 0o700)
  await writeFile(join(root, 'state.json'), 'corrupt primary watch state')
  const env = { ...await serviceEnvironment(root, join(root, 'must-not-be-read')), GPU_WATCH_NOTIFY_SEND: desktop }
  const entry = new URL('./main.ts', import.meta.url).pathname
  await execute(process.execPath, [entry, '--report-failure'], { env })
  await execute(process.execPath, [entry, '--report-failure'], { env })
  const first = await readFile(sends, 'utf8')
  assert.match(first, /^"The scheduled GPU watch failed.*"\n$/u)
  assert.equal(await readFile(join(root, 'state.json'), 'utf8'), 'corrupt primary watch state')
  await writeFile(join(root, 'failure-alert.json'), 'broken failure cooldown')
  await execute(process.execPath, [entry, '--report-failure'], { env: { ...env, FAIL_ORCA: '1' } })
  assert.equal(await readFile(sends, 'utf8'), first + 'desktop\n')
  assert.match(await readFile(join(root, 'failure-alert.json'), 'utf8'), /desktop/u)
  await rm(join(root, 'failure-alert.json'))
  await assert.rejects(execute(process.execPath, [entry, '--report-failure'], { env: { ...env, FAIL_ORCA: '1', FAIL_DESKTOP: '1' } }))
  assert.match(await readFile(join(root, 'failure-alert.json'), 'utf8'), /pending/u)
  await execute(process.execPath, [entry, '--report-failure'], { env })
  assert.equal(await readFile(sends, 'utf8'), first + 'desktop\n' + first)
  await assert.rejects(execute(process.execPath, [entry, '--report-failure'], { env: { ...env, AGENT_SANDBOX_INSTANCE: 'sandbox-test' } }))
})

await test('terminal-free idle alerts retry failed and omitted entries and cool down delivered entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gpu-watch-batch-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const sends = join(root, 'sends')
  const probe = join(root, 'nvidia-smi')
  await writeFile(probe, `#!${process.execPath}\nprocess.stdout.write('0\\n');\n`)
  await chmod(probe, 0o700)
  const scheduler = join(root, 'scheduler')
  await mkdir(scheduler)
  const stateFile = join(root, 'state.json')
  const entry = new URL('./main.ts', import.meta.url).pathname
  const env = { ...await serviceEnvironment(root, scheduler), PAIRED: '1',
    ROSTER_JSON: JSON.stringify({ ok: true, result: { unreachable: [], bots: [
      { id: 'manager-id', name: 'Coordinator', role: 'manager', server: { on: 'peer' } },
    ] } }) }
  for (const count of [4, 80]) {
    const ids = Array.from({ length: count }, (_, index) => (index + 1).toString(16).padStart(32, '0'))
    const now = Date.now()
    const prior: State = { at: now - 60_000, alerts: {}, history: ids.map(id => ({
      id, phase: 'no visible workload', since: now - 60 * 60_000, activity: null,
    })) }
    for (const id of ids) await writeFile(join(scheduler, `${id}.json`), JSON.stringify({ ...lease, id, label: 'x'.repeat(4096) }))
    await writeFile(stateFile, JSON.stringify(prior))
    await writeFile(sends, '')
    if (count === 4) {
      await assert.rejects(execute(process.execPath, [entry], { env: { ...env, FAIL_ORCA: '1' } }), /delivery refused/u)
      assert.deepEqual(parseState(JSON.parse(await readFile(stateFile, 'utf8'))).alerts, {})
    }
    await execute(process.execPath, [entry], { env })
    const value: unknown = JSON.parse(await readFile(stateFile, 'utf8'))
    const state = parseState(value)
    const sent: unknown = JSON.parse((await readFile(sends, 'utf8')).trim())
    assert.equal(typeof sent, 'string')
    assert.ok(typeof sent === 'string')
    for (const id of Object.keys(state.alerts)) assert.ok(sent.includes(id), `cooled undelivered ID ${id}`)
    assert.match(sent, /no visible workload for at least 60 minutes/u)
    assert.doesNotMatch(sent, /xxxxxxxx/u)
    assert.ok(sent.length <= 12000)
    assert.equal(Object.keys(state.alerts).length, ids.filter(id => sent.includes(id)).length)
    if (count === 4) {
      assert.equal(Object.keys(state.alerts).length, count)
      await execute(process.execPath, [entry], { env })
      assert.equal(await readFile(sends, 'utf8'), JSON.stringify(sent) + '\n')
    } else {
      assert.ok(Object.keys(state.alerts).length < count, 'overflow must remain pending')
      await execute(process.execPath, [entry], { env })
      const nextValue: unknown = JSON.parse(await readFile(stateFile, 'utf8'))
      assert.equal(Object.keys(parseState(nextValue).alerts).length, count)
    }
  }
})
