import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { spawn } from 'node:child_process'

import { filePositions, fincore, LoadProgress, modelFiles } from '../load-progress.ts'
import { awaitStage, consumeRequests, findStage, progressIntervalMs, sendRequest, stagingMarker } from '../staging.ts'

async function scratch(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'local-models-staging-'))
  t.after(async () => rm(directory, { recursive: true, force: true }))
  return directory
}

const key = 'c'.repeat(64)

void test('stage requests round-trip and untrusted files are dropped without being followed', async t => {
  const directory = await scratch(t)
  const requests = join(directory, 'requests')
  assert.equal(await sendRequest(requests, 'load', ['alpha']), false)
  await mkdir(requests)
  assert.equal(await sendRequest(requests, 'queued', ['alpha', 'beta', 'alpha']), true)
  assert.equal(await sendRequest(requests, 'load', ['beta']), true)
  await assert.rejects(sendRequest(requests, 'load', ['../escape']))
  const outside = join(directory, 'outside.json')
  await writeFile(outside, JSON.stringify({ version: 1, kind: 'load', aliases: ['gamma'], origin: 'x' }))
  await symlink(outside, join(requests, `${'1'.repeat(13)}-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.json`))
  await writeFile(join(requests, `${'2'.repeat(13)}-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.json`), 'x'.repeat(20_000))
  await writeFile(join(requests, 'not-a-request'), '{}')
  const stale = join(requests, '.old.tmp')
  await writeFile(stale, '')
  await utimes(stale, new Date(0), new Date(0))
  const logs: string[] = []
  const batch = await consumeRequests(requests, message => logs.push(message))
  // Requests from the same millisecond have no defined order.
  assert.deepEqual([...batch.order].sort(), ['alpha', 'beta'])
  assert.deepEqual(new Map(batch.loads), new Map([['alpha', 1], ['beta', 2]]))
  assert.equal(logs.length, 3, logs.join('\n'))
  assert.match(logs.join('\n'), /a symlink/u)
  assert.deepEqual(await readdir(requests), [])
  assert.equal(await readFile(outside, 'utf8'), JSON.stringify({ version: 1, kind: 'load', aliases: ['gamma'], origin: 'x' }))
  assert.deepEqual((await consumeRequests(join(directory, 'absent'), () => undefined)).order, [])
})

void test('progress intervals default to 30 seconds and 0 disables them', () => {
  assert.equal(progressIntervalMs({}), 30_000)
  assert.equal(progressIntervalMs({ LOCAL_MODELS_LOAD_PROGRESS_SECONDS: '0' }), 0)
  assert.equal(progressIntervalMs({ LOCAL_MODELS_LOAD_PROGRESS_SECONDS: '5' }), 5000)
  assert.equal(progressIntervalMs({ LOCAL_MODELS_LOAD_PROGRESS_SECONDS: 'soon' }), 30_000)
})

void test('load progress reports residency, rate and ETA, then idle time, then an estimated end', async () => {
  const gib = 1024 ** 3
  const files = [{ path: '/a', size: 4 * gib }, { path: '/b', size: 4 * gib }]
  let resident = new Map([['/a', gib]])
  const logs: string[] = []
  const progress = new LoadProgress([{ label: 'big from media', files }], {
    log: message => logs.push(message), intervalMs: 30_000, residency: async () => resident,
  })
  await progress.begin(0)
  assert.match(logs.at(-1) ?? '', /loading big from media: 8\.0 GiB in 2 files, 1\.0 GiB already in page cache; progress every 30s/u)
  resident = new Map([['/a', 3 * gib]])
  await progress.sample(30_000)
  assert.match(logs.at(-1) ?? '', /big from media in page cache or read: 3\.0 GiB of 8\.0 GiB \(38%\), 68\.3 MiB\/s, ETA 1m 15s \(estimate\)/u)
  // A page evicted after it was read still counts as read.
  resident = new Map([['/a', 0]])
  await progress.sample(60_000)
  assert.equal(logs.length, 2)
  await progress.sample(90_000)
  assert.match(logs.at(-1) ?? '', /nothing more of big from media reached memory for 1m 00s; 3\.0 GiB of 8\.0 GiB so far/u)
  await progress.sample(120_000)
  assert.equal(logs.length, 3)
  await progress.sample(150_000)
  assert.match(logs.at(-1) ?? '', /reached memory for 2m 00s/u)
  resident = new Map([['/a', 4 * gib], ['/b', 4 * gib]])
  await progress.sample(180_000)
  assert.match(logs.at(-1) ?? '', /all 8\.0 GiB of big from media reached memory after 3m 00s \(estimate; the command may still be loading it\)/u)
  assert.equal(progress.done, true)
})

void test('a model already in page cache is reported as cached, not as loaded', async () => {
  const logs: string[] = []
  const progress = new LoadProgress([{ label: 'fresh copy', files: [{ path: '/a', size: 4096 }] }], {
    log: message => logs.push(message), intervalMs: 30_000, residency: async () => new Map([['/a', 4096]]),
  })
  await progress.begin(0)
  assert.deepEqual(logs, ['local-models: loading fresh copy: 4.0 KiB in 1 files, all already in page cache, so there is no storage progress to report'])
  assert.doesNotMatch(logs.join('\n'), /read all|reached memory after/u)
})

void test('model files follow alias links once and fincore measures their resident pages', async t => {
  const directory = await scratch(t)
  const data = join(directory, 'data')
  await mkdir(join(data, 'nested'), { recursive: true })
  await writeFile(join(data, 'weights.bin'), Buffer.alloc(8192, 1))
  await writeFile(join(data, 'nested', 'config.json'), '{}')
  const view = join(directory, 'view')
  await mkdir(view)
  await symlink(join(data, 'weights.bin'), join(view, 'weights.bin'))
  await symlink(join(data, 'weights.bin'), join(view, 'duplicate.bin'))
  await symlink(join(data, 'nested'), join(view, 'nested'))
  await symlink(view, join(view, 'loop'))
  const files = await modelFiles(view)
  assert.deepEqual(files.map(file => file.path).sort(), [join(data, 'nested', 'config.json'), join(data, 'weights.bin')])
  await readFile(join(data, 'weights.bin'))
  const resident = await fincore([join(data, 'weights.bin'), join(directory, 'missing')])
  assert.equal(resident.has(join(directory, 'missing')), false)
  assert.equal(typeof resident.get(join(data, 'weights.bin')), 'number')
})

void test('waiting on a stage ends when it is published, stalls, or never appears', async t => {
  const directory = await scratch(t)
  const tiers = new Map([['scratch', directory]])
  const options = { log: () => undefined, intervalMs: 10, stallMs: 200, appearMs: 0, pollMs: 20 }
  assert.equal(await awaitStage(tiers, 'alpha', key, options), 'none')
  const started = Date.now()
  assert.equal(await awaitStage(tiers, 'alpha', key, { ...options, appearMs: 100 }), 'none')
  assert(Date.now() - started >= 100)

  const stage = join(directory, '.stage-abc')
  await mkdir(join(stage, 'model'), { recursive: true })
  await writeFile(join(stage, stagingMarker), JSON.stringify({ alias: 'alpha', key, bytes: 10, started: Date.now() }))
  await writeFile(join(stage, 'model', 'part'), 'abc')
  assert.equal((await findStage(tiers, 'alpha', key))?.path, stage)
  assert.equal(await findStage(tiers, 'alpha', 'd'.repeat(64)), undefined)
  assert.equal(await awaitStage(tiers, 'alpha', key, options), 'stalled')

  const logs: string[] = []
  const waiting = awaitStage(tiers, 'alpha', key, { ...options, stallMs: 5000, log: message => logs.push(message) })
  await delay(60)
  await writeFile(join(stage, 'model', 'part'), 'abcdefgh')
  await delay(60)
  await rm(join(stage, stagingMarker))
  assert.equal(await waiting, 'staged')
  assert(logs.some(line => /copying alpha to the scratch SSD: 8 B of 10 B \(80%\)/u.test(line)), logs.join('\n'))
  await mkdir(join(stage, 'model'), { recursive: true })
  await writeFile(join(stage, stagingMarker), JSON.stringify({ alias: 'alpha', key, bytes: 10, started: 0 }))
  await writeFile(join(stage, 'model', 'part'), 'abc')
  const ancient = new Date(Date.now() - 600_000)
  for (const path of [join(stage, 'model', 'part'), join(stage, 'model'), join(stage, stagingMarker), stage]) {
    await utimes(path, ancient, ancient)
  }
  const abandoned: string[] = []
  const quick = Date.now()
  assert.equal(await awaitStage(tiers, 'alpha', key, { ...options, stallMs: 60_000, log: message => abandoned.push(message) }), 'stalled')
  assert(Date.now() - quick < 1000)
  assert.match(abandoned.join('\n'), /unfinished copy of alpha .* stopped 10m 00s ago/u)
})

void test('open file offsets in the command and its children count as read even after reclaim', async t => {
  const directory = await scratch(t)
  const weights = join(directory, 'weights.bin')
  await writeFile(weights, Buffer.alloc(16 * 4096))
  const code = `const fs = require('node:fs'); const fd = fs.openSync(${JSON.stringify(weights)}, 'r');
fs.readSync(fd, Buffer.alloc(8192)); process.stdout.write('ready'); setTimeout(() => {}, 30000)`
  const shell = spawn('bash', ['-c', `"${process.execPath}" -e "$0"; sleep 30`, code], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => { shell.kill('SIGKILL') })
  await new Promise<void>(resolve => { shell.stdout.once('data', () => { resolve() }) })
  assert(shell.pid !== undefined)
  const positions = await filePositions(shell.pid, new Set([weights]))
  assert.equal(positions.get(weights), 8192)
  const logs: string[] = []
  const progress = new LoadProgress([{ label: 'w', files: [{ path: weights, size: 16 * 4096 }] }], {
    log: message => logs.push(message), intervalMs: 1000, residency: async () => new Map(), positions: filePositions,
  })
  await progress.begin(0)
  progress.track(shell.pid)
  await progress.sample(1000)
  assert.match(logs.at(-1) ?? '', /in page cache or read: 8\.0 KiB of 64\.0 KiB/u)
})
