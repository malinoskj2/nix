import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { callerOf, identifyPeer, peerPid } from '../peer.ts'
import type { Caller } from '../peer.ts'
import { limitsStateSchema, stageService } from '../stage-service.ts'
import type { LimitsState, StagePlan, StageServiceOptions } from '../stage-service.ts'
import { maxRequestBytes, sendRequest } from '../staging.ts'

const gib = 1024 ** 3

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
  readonly idle: () => Promise<void>
  as: (key: string) => void
}

async function serve(t: TestContext, options: Partial<StageServiceOptions> & {
  readonly plans?: Readonly<Record<string, StagePlan>>
} = {}): Promise<Harness> {
  const directory = await scratch(t)
  const socket = join(directory, 'stage.sock')
  const logs: string[] = []
  const staged: string[] = []
  const loads = new Map<string, number>()
  let caller: Caller = { key: 'sandbox-a', label: 'sandbox a' }
  const plans = options.plans ?? { alpha: { copyBytes: gib }, beta: { copyBytes: gib } }
  const service = stageService({
    identify: () => caller,
    log: message => { logs.push(message) },
    plan: aliases => new Map(aliases.map(alias => [alias, plans[alias] ?? { count: false, refusal: 'not in the catalog' }])),
    recordLoads: batch => {
      for (const [alias, count] of batch) loads.set(alias, (loads.get(alias) ?? 0) + count)
    },
    stage: alias => {
      staged.push(alias)
    },
    ...options,
  })
  await new Promise<void>(resolve => { service.server.listen(socket, resolve) })
  t.after(() => { service.server.close() })
  return { socket, logs, staged, loads, idle: service.idle, as: key => { caller = { key, label: key } } }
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
  assert.deepEqual([...harness.loads], [['alpha', 1]])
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

void test('repeated loads count once per caller per cooldown, and requests are rate limited per caller', async t => {
  const harness = await serve(t, { limits: { callerRequests: 5, globalRequests: 8 } })
  for (let index = 0; index < 5; index += 1) {
    const sent = await sendRequest(harness.socket, 'load', ['alpha'])
    assert('reply' in sent, JSON.stringify(sent))
  }
  const limited = await sendRequest(harness.socket, 'load', ['alpha'])
  assert.deepEqual(limited, { problem: 'too many stage requests; try again later' })
  harness.as('sandbox-b')
  for (let index = 0; index < 3; index += 1) await sendRequest(harness.socket, 'load', ['alpha'])
  assert.deepEqual(await sendRequest(harness.socket, 'queued', ['beta']), { problem: 'too many stage requests; try again later' })
  await harness.idle()
  assert.deepEqual([...harness.loads], [['alpha', 2]])
  // Queued requests stage without counting a load.
  assert.equal(harness.loads.has('beta'), false)
})

void test('copies are charged to the caller, and the budget and queue bound what one caller can start', async t => {
  let release: () => void = () => undefined
  const blocked = new Promise<void>(resolve => { release = resolve })
  const staged: string[] = []
  const harness = await serve(t, {
    plans: {
      alpha: { copyBytes: 400 * gib }, beta: { copyBytes: 400 * gib }, cached: { copyBytes: 0 },
      large: { count: true, refusal: 'too large for the scratch SSD' },
    },
    stage: async alias => {
      staged.push(alias)
      await blocked
    },
  })
  const first = await sendRequest(harness.socket, 'queued', ['alpha', 'beta', 'cached', 'large'])
  assert('reply' in first, JSON.stringify(first))
  assert.deepEqual(first.reply, {
    accepted: ['alpha', 'cached'],
    refused: { beta: 'over the copy budget for today', large: 'too large for the scratch SSD' },
  })
  // An alias already queued or copying costs nothing more.
  const again = await sendRequest(harness.socket, 'queued', ['alpha'])
  assert('reply' in again && again.reply.accepted.includes('alpha'))
  harness.as('sandbox-b')
  const other = await sendRequest(harness.socket, 'load', ['beta', 'large'])
  assert('reply' in other && other.reply.accepted.includes('beta'))
  release()
  await harness.idle()
  assert.deepEqual(staged, ['alpha', 'beta'])
  assert.deepEqual([...harness.loads], [['beta', 1], ['large', 1]])
})

void test('aliases a queued job waits on are held from eviction while other copies are placed', async t => {
  const keeps: string[][] = []
  let now = 0
  const harness = await serve(t, {
    plans: { alpha: { copyBytes: gib }, waiting: { copyBytes: 0 } },
    now: () => now,
    stage: (_alias, keep) => {
      keeps.push([...keep].sort((a, b) => a.localeCompare(b)))
    },
    afterQueue: keep => {
      keeps.push([...keep].sort((a, b) => a.localeCompare(b)))
    },
  })
  assert('reply' in await sendRequest(harness.socket, 'queued', ['waiting']))
  assert('reply' in await sendRequest(harness.socket, 'load', ['alpha']))
  await harness.idle()
  assert.deepEqual(keeps, [['alpha', 'waiting'], ['waiting']])
  now = 7 * 60 * 60 * 1000
  harness.as('sandbox-b')
  assert('reply' in await sendRequest(harness.socket, 'load', ['alpha']))
  await harness.idle()
  assert.deepEqual(keeps.slice(2), [['alpha'], []])
})

void test('limits, counted loads and holds survive the service exiting when idle', async t => {
  let saved: LimitsState | undefined
  const first = await serve(t, { limits: { callerRequests: 2 }, saveLimits: state => { saved = state } })
  assert('reply' in await sendRequest(first.socket, 'load', ['alpha']))
  assert('reply' in await sendRequest(first.socket, 'queued', ['beta']))
  await first.idle()
  const keeps: string[][] = []
  const second = await serve(t, {
    limits: { callerRequests: 2 },
    limitsState: limitsStateSchema.parse(structuredClone(saved)),
    stage: (_alias, keep) => { keeps.push([...keep].sort((a, b) => a.localeCompare(b))) },
  })
  assert.deepEqual(await sendRequest(second.socket, 'load', ['alpha']), { problem: 'too many stage requests; try again later' })
  second.as('sandbox-b')
  assert('reply' in await sendRequest(second.socket, 'load', ['alpha']))
  await second.idle()
  assert.deepEqual([...second.loads], [['alpha', 1]])
  assert.deepEqual(keeps, [['alpha', 'beta']])
})

void test('the kernel reports the connecting process, and callers map to the host, a container or a namespace', async t => {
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
  assert.equal(peerPid(socket), process.pid)
  assert.equal((await identifyPeer(socket)).key, (await callerOf(process.pid)).key)
  socket.destroy()

  const proc = join(directory, 'proc')
  const id = 'a'.repeat(64)
  await mkdir(join(proc, 'self', 'ns'), { recursive: true })
  await symlink('pid:[1]', join(proc, 'self', 'ns', 'pid'))
  for (const [pid, cgroup, namespace] of [['10', `0::/system.slice/docker-${id}.scope\n`, 'pid:[2]'], ['11', '0::/user.slice\n', 'pid:[1]'],
    ['12', '0::/user.slice\n', 'pid:[3]']] as const) {
    await mkdir(join(proc, pid, 'ns'), { recursive: true })
    await writeFile(join(proc, pid, 'cgroup'), cgroup)
    await symlink(namespace, join(proc, pid, 'ns', 'pid'))
  }
  assert.deepEqual(await callerOf(10, proc), { key: `container:${id}`, label: `sandbox container ${id.slice(0, 12)}` })
  assert.deepEqual(await callerOf(11, proc), { key: 'host', label: 'the host' })
  assert.equal((await callerOf(12, proc)).key, 'pidns:pid:[3]')
})
