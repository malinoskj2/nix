import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { awaitStage, findStage, progressIntervalMs, stagingMarker } from '../staging.ts'

async function scratch(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'local-models-staging-'))
  t.after(async () => rm(directory, { recursive: true, force: true }))
  return directory
}

const key = 'c'.repeat(64)

void test('progress intervals default to 30 seconds and 0 disables them', () => {
  assert.equal(progressIntervalMs({}), 30_000)
  assert.equal(progressIntervalMs({ LOCAL_MODELS_LOAD_PROGRESS_SECONDS: '0' }), 0)
  assert.equal(progressIntervalMs({ LOCAL_MODELS_LOAD_PROGRESS_SECONDS: '5' }), 5000)
  assert.equal(progressIntervalMs({ LOCAL_MODELS_LOAD_PROGRESS_SECONDS: 'soon' }), 30_000)
})

void test('a copy published between scans wakes readers for that exact revision', async t => {
  const directory = await scratch(t)
  const tiers = new Map([['scratch', directory], ['missing', join(directory, 'absent')]])
  const options = { log: () => undefined, intervalMs: 30_000, stallMs: 60_000, appearMs: 4000, pollMs: 4000 }
  const incoming = join(directory, '.incoming')
  await mkdir(incoming)
  await writeFile(join(incoming, 'manifest.json'), JSON.stringify({ alias: 'alpha', key }))
  const waiting = awaitStage(tiers, 'alpha', key, options)
  await delay(50)
  const start = Date.now()
  await rename(incoming, join(directory, `alpha-${key}`))
  assert.equal(await waiting, 'staged')
  assert(Date.now() - start < 2000)
  assert.equal(await awaitStage(tiers, 'alpha', key, options), 'staged')
  assert.equal(await awaitStage(tiers, 'alpha', 'a'.repeat(64), { ...options, appearMs: 0 }), 'none')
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
  const waiting = awaitStage(tiers, 'alpha', key, { ...options, stallMs: 5000, log: message => { logs.push(message) } })
  await delay(60)
  await writeFile(join(stage, 'model', 'part'), 'abcdefgh')
  await delay(60)
  await rm(join(stage, stagingMarker))
  assert.equal(await waiting, 'staged')
  assert(logs.some(line => line.includes('copying alpha to the scratch SSD: 8 B of 10 B (80%)')), logs.join('\n'))
  await mkdir(join(stage, 'model'), { recursive: true })
  await writeFile(join(stage, stagingMarker), JSON.stringify({ alias: 'alpha', key, bytes: 10, started: 0 }))
  await writeFile(join(stage, 'model', 'part'), 'abc')
  const ancient = new Date(Date.now() - 600_000)
  for (const path of [join(stage, 'model', 'part'), join(stage, 'model'), join(stage, stagingMarker), stage]) {
    await utimes(path, ancient, ancient)
  }
  const abandoned: string[] = []
  const quick = Date.now()
  assert.equal(await awaitStage(tiers, 'alpha', key, { ...options, stallMs: 60_000, log: message => { abandoned.push(message) } }), 'stalled')
  assert(Date.now() - quick < 1000)
  assert.match(abandoned.join('\n'), /unfinished copy of alpha .* stopped 10m 00s ago/u)
})
