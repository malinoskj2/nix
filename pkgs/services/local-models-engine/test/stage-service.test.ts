import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { close } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { promisify } from 'node:util'

import { callerOf, identifyPeer, peerCredentials, verifiedCaller } from '../peer.ts'
import type { Caller } from '../peer.ts'
import { limitsStateSchema, stageService } from '../stage-service.ts'
import type { LimitsState, StagePlan, StageServiceOptions } from '../stage-service.ts'
import { maxRequestBytes } from '../staging.ts'
import { sendRequest } from './request.ts'

const gib = 1024 ** 3
const copy = (bytes: number): StagePlan => ({ action: 'copy', bytes })
const cached: StagePlan = { action: 'skip', reason: 'already on an SSD' }

async function scratch(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'local-models-stage-'))
  t.after(async () => rm(directory, { recursive: true, force: true }))
  return directory
}

interface Harness {
  readonly socket: string
  readonly logs: string[]
  readonly staged: string[]
  readonly loads: Map<string, number>
  readonly holds: [string, number][]
  readonly idle: () => Promise<void>
  readonly quietSince: () => number | undefined
  readonly connections: () => Promise<number>
  as: (key: string) => void
}

async function serve(t: TestContext, options: Partial<StageServiceOptions> & {
  readonly plans?: Readonly<Record<string, StagePlan>>
} = {}): Promise<Harness> {
  const directory = await scratch(t)
  const socket = join(directory, 'stage.sock')
  const logs: string[] = []
  const staged: string[] = []
  const holds: [string, number][] = []
  const loads = new Map<string, number>()
  let caller: Caller = { key: 'sandbox-a', label: 'sandbox a' }
  const plans: Readonly<Record<string, StagePlan>> = options.plans ?? { alpha: copy(gib), beta: copy(gib) }
  const service = stageService({
    identify: () => caller,
    log: message => { logs.push(message) },
    plan: aliases => new Map(aliases.map(alias => [alias, plans[alias] ?? { action: 'refuse', count: false, reason: 'not in the catalog' }])),
    recordLoads: batch => {
      for (const [alias, count] of batch) loads.set(alias, (loads.get(alias) ?? 0) + count)
    },
    hold: (aliases, until) => {
      for (const alias of aliases) holds.push([alias, until])
    },
    stage: alias => {
      staged.push(alias)
    },
    ...options,
  })
  await new Promise<void>(resolve => { service.server.listen(socket, resolve) })
  t.after(() => { service.server.close() })
  return {
    socket, logs, staged, loads, holds, idle: service.idle, quietSince: service.quietSince,
    connections: async () => new Promise((resolve, reject) => {
      service.server.getConnections((error, count) => { if (error === null) resolve(count); else reject(error) })
    }),
    as: key => { caller = { key, label: key } },
  }
}

async function raw(socket: string, payload: string | Buffer, options: { end?: boolean } = {}): Promise<string> {
  return new Promise(resolve => {
    const client = createConnection(socket)
    let text = ''
    client.setEncoding('utf8').on('data', (data: string) => { text += data })
    client.once('error', () => { resolve(text) })
    client.once('close', () => { resolve(text) })
    client.write(payload)
    if (options.end === true) client.end()
  })
}

const limited = { problem: 'too many stage requests; try again later' }

void test('a request names no caller; the service attributes it from the connection and rejects extra fields', async t => {
  const harness = await serve(t)
  const forged = await raw(harness.socket, `${JSON.stringify({ version: 1, kind: 'load', aliases: ['alpha'], origin: 'host' })}\n`)
  assert.deepEqual(JSON.parse(forged), { error: 'not a stage request' })
  assert.match(harness.logs.join('\n'), /refused a stage request from sandbox a: not a stage request/u)
  const sent = await sendRequest(harness.socket, 'load', ['alpha', 'alpha', 'missing'])
  assert('reply' in sent, JSON.stringify(sent))
  assert.deepEqual(sent.reply, { accepted: ['alpha'], refused: { missing: 'not in the catalog' } })
  await harness.idle()
  assert.deepEqual(harness.staged, ['alpha'])
  assert.deepEqual([...harness.loads], [['alpha', 0.5]])
  assert.match(harness.logs.join('\n'), /load request from sandbox a: alpha accepted; refused missing \(not in the catalog\)/u)
})

void test('oversized, slow and junk connections are cut off without starving later requests', async t => {
  const harness = await serve(t, { limits: { readTimeoutMs: 150, callerConnections: 2 } })
  const oversized = await raw(harness.socket, Buffer.alloc(maxRequestBytes * 4, 0x61))
  assert.match(oversized, /request larger than 4\.0 KiB/u)
  assert.match(await raw(harness.socket, 'not json\n'), /request is not JSON/u)
  assert.match(await raw(harness.socket, '{"version":1,', { end: true }), /closed before a complete request/u)
  const idle = [raw(harness.socket, ''), raw(harness.socket, '')]
  await delay(50)
  assert.match(await raw(harness.socket, ''), /too many open stage connections/u)
  for (const reply of await Promise.all(idle)) assert.match(reply, /no complete request in time/u)
  harness.as('sandbox-b')
  const sent = await sendRequest(harness.socket, 'queued', ['alpha'])
  assert('reply' in sent, JSON.stringify(sent))
  assert.deepEqual(sent.reply.accepted, ['alpha'])
})

void test('peers that keep their write half open after the reply are disconnected and free their slots', async t => {
  const harness = await serve(t, { limits: { connections: 2, callerConnections: 2, readTimeoutMs: 50 } })
  const held: Socket[] = []
  t.after(() => { for (const socket of held) socket.destroy() })
  for (const payload of ['', `${JSON.stringify({ version: 1, kind: 'load', aliases: ['alpha'] })}\n`]) {
    const socket = createConnection({ path: harness.socket, allowHalfOpen: true })
    held.push(socket)
    socket.on('error', () => undefined)
    socket.resume()
    socket.write(payload)
    await new Promise(resolve => { socket.once('end', resolve) })
  }
  // The clients never end their side; the server must still close the connections on its own.
  for (let waited = 0; await harness.connections() > 0 && waited < 2000; waited += 20) await delay(20)
  assert.equal(await harness.connections(), 0)
  assert.notEqual(harness.quietSince(), undefined)
  harness.as('sandbox-b')
  const sent = await sendRequest(harness.socket, 'load', ['beta'], 1000)
  assert('reply' in sent, JSON.stringify(sent))
})

void test('every connection counts toward the rate limit, valid or not, and refusals are logged once per interval', async t => {
  const harness = await serve(t, { limits: { callerRequests: 4, readTimeoutMs: 100 } })
  assert.match(await raw(harness.socket, 'junk\n'), /request is not JSON/u)
  assert.match(await raw(harness.socket, '{"version":2}\n'), /not a stage request/u)
  assert.match(await raw(harness.socket, ''), /no complete request in time/u)
  assert('reply' in await sendRequest(harness.socket, 'load', ['alpha']))
  for (let index = 0; index < 5; index += 1) assert.match(await raw(harness.socket, 'junk\n'), /too many stage requests/u)
  assert.deepEqual(await sendRequest(harness.socket, 'load', ['alpha']), limited)
  const refusals = harness.logs.filter(line => line.includes('refused a stage request'))
  assert.equal(refusals.length, 1, refusals.join('\n'))
  harness.as('sandbox-b')
  assert('reply' in await sendRequest(harness.socket, 'load', ['beta']))
})

void test('a flood of refused connections writes nothing, and saves coalesce to one running and one pending', { timeout: 10_000 }, async t => {
  let release: () => void = () => undefined
  let writes = 0
  let last: LimitsState | undefined
  const harness = await serve(t, {
    limits: { callerRequests: 3 },
    saveLimits: async state => {
      writes += 1
      last = state
      await new Promise<void>(resolve => { release = resolve })
    },
  })
  const sent = await Promise.all([0, 1, 2].map(async () => sendRequest(harness.socket, 'load', ['alpha'])))
  for (const result of sent) assert('reply' in result, JSON.stringify(result))
  for (let index = 0; index < 50; index += 1) assert.match(await raw(harness.socket, 'junk\n'), /too many stage requests/u)
  // Three admitted requests while the first write is still running: one write, then one more with the latest state.
  assert.equal(writes, 1)
  release()
  await delay(20)
  assert.equal(writes, 2)
  release()
  await harness.idle()
  assert.equal(writes, 2)
  assert.equal(last?.requests['sandbox-a']?.length, 3)
})

void test('a peer that cannot be verified is refused and still counts toward a shared limit', async t => {
  const harness = await serve(t, {
    identify: () => { throw new Error('the peer exited before it could be identified') },
    limits: { callerRequests: 2 },
  })
  assert.deepEqual(await sendRequest(harness.socket, 'load', ['alpha']),
    { problem: 'could not verify the connecting process: the peer exited before it could be identified' })
  assert.match(await raw(harness.socket, 'junk\n'), /could not verify/u)
  assert.deepEqual(await sendRequest(harness.socket, 'load', ['alpha']), limited)
  await harness.idle()
  assert.deepEqual(harness.staged, [])
  assert.equal(harness.loads.size, 0)
})

void test('repeated loads count once per caller per cooldown, and requests are rate limited per caller', async t => {
  const harness = await serve(t, { limits: { callerRequests: 5, globalRequests: 8 }, isHost: caller => caller.key === 'host' })
  for (let index = 0; index < 5; index += 1) {
    const sent = await sendRequest(harness.socket, 'load', ['alpha'])
    assert('reply' in sent, JSON.stringify(sent))
  }
  assert.deepEqual(await sendRequest(harness.socket, 'load', ['alpha']), limited)
  harness.as('host')
  for (let index = 0; index < 3; index += 1) await sendRequest(harness.socket, 'load', ['alpha'])
  assert.deepEqual(await sendRequest(harness.socket, 'queued', ['beta']), limited)
  await harness.idle()
  // A sandbox's load counts half of the host's.
  assert.deepEqual([...harness.loads], [['alpha', 1.5]])
  assert.equal(harness.loads.has('beta'), false)
})

void test('copies are charged to the caller, and the budget and queue bound what one caller can start', async t => {
  let release: () => void = () => undefined
  const blocked = new Promise<void>(resolve => { release = resolve })
  const staged: string[] = []
  const harness = await serve(t, {
    plans: {
      alpha: copy(400 * gib), beta: copy(400 * gib), cached,
      large: { action: 'refuse', count: true, reason: 'too large for the scratch SSD' },
      bundle: copy(0),
    },
    stage: async alias => {
      staged.push(alias)
      await blocked
    },
  })
  const first = await sendRequest(harness.socket, 'queued', ['alpha', 'beta', 'cached', 'large', 'bundle'])
  assert('reply' in first, JSON.stringify(first))
  assert.deepEqual(first.reply, {
    accepted: ['alpha', 'cached', 'bundle'],
    refused: { beta: 'over the copy budget for today', large: 'too large for the scratch SSD' },
  })
  // Holds go only to what was placed.
  assert.deepEqual(harness.holds.map(([alias]) => alias), ['alpha', 'cached', 'bundle'])
  // An alias already queued or copying costs nothing more.
  const again = await sendRequest(harness.socket, 'queued', ['alpha'])
  assert('reply' in again && again.reply.accepted.includes('alpha'))
  harness.as('sandbox-b')
  const other = await sendRequest(harness.socket, 'load', ['beta', 'large'])
  assert('reply' in other && other.reply.accepted.includes('beta'))
  release()
  await harness.idle()
  // A view that needs a copy is copied even when its own files are empty.
  assert.deepEqual(staged, ['alpha', 'bundle', 'beta'])
  assert.deepEqual([...harness.loads], [['beta', 0.5], ['large', 0.5]])
})

void test('a caller can hold only so many models, and a hold reaches the shared store before the reply', async t => {
  const keeps: string[][] = []
  const plans = Object.fromEntries(['a', 'b', 'c', 'd'].map(alias => [alias, cached]))
  const harness = await serve(t, {
    plans: { ...plans, alpha: copy(gib) },
    limits: { callerHolds: 3 },
    stage: (_alias, keep) => { keeps.push([...keep]) },
  })
  const first = await sendRequest(harness.socket, 'queued', ['a', 'b', 'c', 'd'])
  assert('reply' in first, JSON.stringify(first))
  assert.deepEqual(first.reply.accepted, ['a', 'b', 'c'])
  assert.match(first.reply.refused['d'] ?? '', /too many models already held/u)
  assert.deepEqual(harness.holds.map(([alias]) => alias), ['a', 'b', 'c'])
  // Renewing a hold the caller already has is fine; another caller has its own allowance.
  assert('reply' in await sendRequest(harness.socket, 'queued', ['a']))
  harness.as('sandbox-b')
  const other = await sendRequest(harness.socket, 'queued', ['d', 'alpha'])
  assert('reply' in other && other.reply.accepted.length === 2, JSON.stringify(other))
  await harness.idle()
  assert.deepEqual(keeps, [['alpha']])
})

void test('a cached model evicted before its hold landed is queued for a copy again', async t => {
  let planned = 0
  const harness = await serve(t, {
    plan: aliases => {
      planned += 1
      return new Map(aliases.map(alias => [alias, planned === 1 ? cached : copy(gib)]))
    },
  })
  const sent = await sendRequest(harness.socket, 'queued', ['alpha'])
  assert('reply' in sent && sent.reply.accepted.includes('alpha'), JSON.stringify(sent))
  await harness.idle()
  assert.deepEqual(harness.staged, ['alpha'])
})

void test('limits, counted loads and holds survive the service exiting when idle', async t => {
  let saved: LimitsState | undefined
  const first = await serve(t, { limits: { callerRequests: 2, callerHolds: 1 }, saveLimits: state => { saved = state } })
  assert('reply' in await sendRequest(first.socket, 'load', ['alpha']))
  assert('reply' in await sendRequest(first.socket, 'queued', ['beta']))
  await first.idle()
  const second = await serve(t, {
    limits: { callerRequests: 3, callerHolds: 1 },
    limitsState: limitsStateSchema.parse(structuredClone(saved)),
  })
  const held = await sendRequest(second.socket, 'queued', ['alpha'])
  assert('reply' in held && held.reply.refused['alpha'] !== undefined, JSON.stringify(held))
  assert.deepEqual(await sendRequest(second.socket, 'load', ['alpha']), limited)
  second.as('sandbox-b')
  assert('reply' in await sendRequest(second.socket, 'load', ['alpha']))
  await second.idle()
  assert.deepEqual([...second.loads], [['alpha', 0.5]])
})

async function fakeProc(directory: string, pids: Record<string, { cgroup: string; namespace: string }>, pidfds: Record<string, string>) {
  const proc = join(directory, 'proc')
  await mkdir(join(proc, 'self', 'ns'), { recursive: true })
  await mkdir(join(proc, 'self', 'fdinfo'), { recursive: true })
  await symlink('pid:[1]', join(proc, 'self', 'ns', 'pid'))
  for (const [pid, { cgroup, namespace }] of Object.entries(pids)) {
    await mkdir(join(proc, pid, 'ns'), { recursive: true })
    await writeFile(join(proc, pid, 'cgroup'), cgroup)
    await symlink(namespace, join(proc, pid, 'ns', 'pid'))
  }
  for (const [fd, pid] of Object.entries(pidfds)) await writeFile(join(proc, 'self', 'fdinfo', fd), `pos:\t0\nflags:\t02000002\nPid:\t${pid}\n`)
  return proc
}

void test('the kernel reports and pins the connecting process, and callers map to the host, a container or a namespace', async t => {
  const directory = await scratch(t)
  const path = join(directory, 'peer.sock')
  const accepted = new Promise<Socket>(resolve => {
    const server = createServer(resolve)
    server.listen(path)
    t.after(() => { server.close() })
  })
  const client = createConnection(path)
  t.after(() => { client.destroy() })
  const socket = await accepted
  const credentials = peerCredentials(socket)
  assert.equal(credentials.pid, process.pid)
  assert.equal(credentials.uid, process.geteuid?.())
  assert(credentials.pidfd > 2)
  assert.equal((await identifyPeer(socket)).key, (await callerOf(process.pid)).key)
  socket.destroy()

  const id = 'a'.repeat(64)
  const uid = process.geteuid?.() ?? 0
  const proc = await fakeProc(directory, {
    10: { cgroup: `0::/system.slice/docker-${id}.scope\n`, namespace: 'pid:[2]' },
    11: { cgroup: '0::/user.slice\n', namespace: 'pid:[1]' },
    12: { cgroup: '0::/user.slice\n', namespace: 'pid:[3]' },
  }, { 20: '10', 21: '11', 22: '12', 23: '-1', 24: '99' })
  assert.deepEqual(await verifiedCaller({ pid: 10, uid, pidfd: 20 }, proc), { key: `container:${id}`, label: `sandbox container ${id.slice(0, 12)}` })
  assert.deepEqual(await verifiedCaller({ pid: 11, uid, pidfd: 21 }, proc), { key: 'host', label: 'the host' })
  assert.equal((await verifiedCaller({ pid: 12, uid, pidfd: 22 }, proc)).key, 'pidns:pid:[3]')
  // A reaped peer, a reused PID and another user's process are all refused.
  await assert.rejects(verifiedCaller({ pid: 10, uid, pidfd: 23 }, proc), /exited before it could be identified/u)
  await assert.rejects(verifiedCaller({ pid: 10, uid, pidfd: 24 }, proc), /exited before it could be identified/u)
  await assert.rejects(verifiedCaller({ pid: 10, uid: uid + 1, pidfd: 20 }, proc), /runs as uid/u)
})

void test('a peer that exits and is reaped after connecting is refused, though the kernel pinned it', async t => {
  const directory = await scratch(t)
  const path = join(directory, 'peer.sock')
  const accepted = new Promise<Socket>(resolve => {
    const server = createServer(resolve)
    server.listen(path)
    t.after(() => { server.close() })
  })
  await new Promise(resolve => { setImmediate(resolve) })
  const child = spawn(process.execPath, ['-e', `require('node:net').createConnection(${JSON.stringify(path)}).on('connect', () => process.exit(0))`])
  const socket = await accepted
  const credentials = peerCredentials(socket)
  await new Promise(resolve => { child.once('exit', resolve) })
  try {
    assert.equal(credentials.pid, child.pid)
    await assert.rejects(verifiedCaller(credentials), /exited before it could be identified/u)
  } finally {
    await promisify(close)(credentials.pidfd)
    socket.destroy()
  }
})
