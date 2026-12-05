import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { fixture, modelFixtures, packFixture, temp } from './launcher.fixture.ts'
import { MOE_DEFAULT, MOE_PROFILES, preparedPack, resolveModel, serverCommand, strataPack } from './models.ts'
import { BoundedLog, sessionLog } from './session-log.ts'
import { settings } from './settings.ts'

const timeout = 15000
const logName = 'qwen-opencode-regular'

test('readiness needs every file of the selected model', t => {
  const f = fixture(t)
  const entry = modelFixtures.moe.uncensored
  const [alias, first] = entry
  const second = first.replace('-00001-of-', '-00002-of-')
  f.json('catalog.json', { entries: { [alias]: { files: [first, second].map(target => ({ target, size: 4 })) } } })
  const path = f.path(`by-name/${alias}/${second}`)
  writeFileSync(path, 'fa')
  assert.throws(() => resolveModel(settings(f.env), entry), /Missing or incomplete model: .*00002-of-00002/u)
  writeFileSync(path, 'fake')
  assert.equal(resolveModel(settings(f.env), entry), f.path(`by-name/${alias}/${first}`))
})

type Pack = ReturnType<typeof packFixture>

function assertOnlyPack(f: Pack, expected: string[]): void {
  assert.deepEqual(readdirSync(f.config.cache).filter(name => !name.endsWith('.lock')), expected)
}

function build(f: Pack, mode = 'good'): Promise<string> {
  return strataPack({ ...f.config, env: { ...f.env, PACK_MODE: mode } }, f.model)
}

test('legacy picker discovers the shared Strata pack while tiered discovery requires the media probe', { timeout }, async t => {
  const f = packFixture(t)
  assert.equal(await build(f), f.pack)
  const shared = f.path('shared')
  await mkdir(shared)
  const oldPack = join(shared, basename(f.pack))
  await rename(f.pack, oldPack)
  const config = { ...f.config, env: { ...f.env, QWEN_SHARED_STRATA_PACKS: shared } }
  assert.equal(preparedPack(config, f.model), oldPack)

  const catalog: unknown = JSON.parse(f.read('catalog.json'))
  assert(catalog !== null && typeof catalog === 'object')
  const media = f.path('media')
  f.json('catalog.json', { ...catalog, cacheTiers: {}, defaultStore: 'media', stores: { media } })
  const probe = f.path('bin/local-models')
  await writeFile(probe, `#!${process.execPath}\nprocess.exitCode = 1\n`, { mode: 0o755 })
  assert.equal(preparedPack(config, f.model), undefined)
  await writeFile(probe, `#!${process.execPath}
const [, , action, rootFlag, root, packFlag, pack] = process.argv
if (action !== 'probe' || rootFlag !== '--root' || root !== process.env.FIXTURE ||
    packFlag !== '--generated' || !pack.startsWith(root + '/media/generated/strata/flash/')) process.exitCode = 1
else process.stdout.write(${JSON.stringify(oldPack)} + '\\n')
`)
  assert.match(preparedPack(config, f.model) ?? '', /\/media\/generated\/strata\/flash\/[a-f0-9]{64}$/u)
})

test('failed pack builds publish nothing and a retry builds once', { timeout }, async t => {
  const f = packFixture(t)
  await assert.rejects(build(f, 'crash'), /strata-pack exited with code 1/u)
  assertOnlyPack(f, [])
  assert.equal(await build(f), f.pack)
  assert.equal(await build(f), f.pack)
  assertOnlyPack(f, [basename(f.pack)])
  assert.deepEqual(f.tokens('pack.log'), ['crash', 'good'])
})

test('a partial pack with successful status is refused', { timeout }, async t => {
  const f = packFixture(t)
  await assert.rejects(build(f, 'partial'), /is incomplete/u)
  assertOnlyPack(f, [])
})

test('a preexisting incomplete pack is rebuilt', { timeout }, async t => {
  const f = packFixture(t)
  await mkdir(join(f.pack, 'tokenizer'), { recursive: true })
  await writeFile(join(f.pack, 'tokenizer', 'vocab.json'), '{"a": 0}')
  const pack = await build(f)
  assert((await stat(join(pack, 'native_experts.txt'))).isFile())
  assertOnlyPack(f, [basename(f.pack)])
  assert.deepEqual(f.tokens('pack.log'), ['good'])
})

test('concurrent requests all return a complete pack built once', { timeout }, async t => {
  const f = packFixture(t)
  const results = await Promise.all([build(f), build(f), build(f), build(f)])
  for (const pack of results) {
    assert.equal(pack, f.pack)
    assert((await stat(join(pack, 'native_experts.txt'))).size > 0)
    assert((await stat(join(pack, 'experts.bin'))).size > 0)
    assert.deepEqual(JSON.parse(await readFile(join(pack, 'tokenizer', 'tokenizer.json'), 'utf8')), {})
  }
  assertOnlyPack(f, [basename(f.pack)])
  assert.deepEqual(f.tokens('pack.log'), ['good'])
})

test('replacing a shard and its digest rebuilds the cached pack', { timeout }, async t => {
  const f = packFixture(t)
  await build(f)
  await writeFile(f.model, 'replaced')
  f.catalog('d'.repeat(64))
  const pack = await build(f)
  const source = JSON.parse(await readFile(join(pack, 'source.json'), 'utf8'))
  assert.equal(source.shards[basename(f.model)], 'd'.repeat(64))
  assertOnlyPack(f, [basename(f.pack)])
  assert.deepEqual(f.tokens('pack.log'), ['good', 'good'])
})

test('switching Strata builds invalidates the cached pack', { timeout }, async t => {
  const f = packFixture(t)
  await build(f)
  const bin = f.path('other/bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'strata'), '', { mode: 0o700 })
  await strataPack({ ...f.config, env: { ...f.env, PATH: `${bin}:${f.env['PATH'] ?? ''}` } }, f.model)
  assert.deepEqual(f.tokens('pack.log'), ['good', 'good'])
})

test('the next pack build removes staging from a killed build', { timeout }, async t => {
  const f = packFixture(t)
  const leftover = join(f.config.cache, `.${basename(f.pack)}.killed/pack`)
  await mkdir(leftover, { recursive: true })
  await writeFile(join(leftover, 'experts.bin'), 'partial')
  await build(f)
  assertOnlyPack(f, [basename(f.pack)])
})

test('the Strata server runs offline', { timeout }, async t => {
  const f = packFixture(t)
  const command = await serverCommand({ model: f.model, key: 'key', port: 1, directory: f.root, context: 4096, alias: 'qwen' },
    { mode: 'moe', profile: MOE_PROFILES[MOE_DEFAULT], env: f.env, pack: await build(f) })
  assert(command.includes('--offline'))
})

test('the dense server quantizes both KV caches only when asked', async t => {
  const f = packFixture(t)
  const server = { model: f.model, key: 'key', port: 1, directory: f.root, context: 262144, alias: 'qwen' }
  const plain = await serverCommand(server, { mode: 'dense' })
  const quantized = await serverCommand({ ...server, alias: 'quantized-qwen' }, { mode: 'dense', kv: 'q4_0' })
  assert(!plain.includes('--cache-type-k'))
  assert(!plain.includes('--flash-attn'))
  assert.deepEqual(quantized.slice(-6), ['--flash-attn', 'on', '--cache-type-k', 'q4_0', '--cache-type-v', 'q4_0'])
  assert.equal(quantized[quantized.indexOf('--ctx-size') + 1], '262144')
})

test('log rotation bounds both the active file and the single backup', async t => {
  const path = join(temp(t), 'session.log')
  const log = new BoundedLog(path, 64)
  log.follow(Readable.from([Buffer.alloc(1000, 'x')]))
  await log.close()
  assert.equal((await stat(path)).size, 1000 % 64)
  assert.equal((await stat(`${path}.1`)).size, 64)
  log.write(Buffer.from('after close is dropped'))
  assert.equal((await stat(path)).size, 1000 % 64)
})

function oldLogs(root: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const name = `${logName}-20260101-0000${String(index).padStart(2, '0')}-old${String(index)}.log`
    const path = join(root, name)
    writeFileSync(path, 'old')
    writeFileSync(`${path}.1`, 'old')
    utimesSync(path, index, index)
    return path
  })
}

function logs(state: string, suffix = '.log'): string[] {
  return readdirSync(state).filter(name => name.startsWith(`${logName}-2`) && name.endsWith(suffix))
}

test('retention keeps only the newest logs and backups of the same launcher', t => {
  const state = temp(t)
  const sessions = oldLogs(state, 12)
  const other = join(state, `${logName}-moe-20260101-000000-abc.log`)
  writeFileSync(other, 'other')
  const session = sessionLog(state, logName, 4)
  session.close()
  assert.equal(readFileSync(session.path, 'utf8'), '')
  assert.deepEqual(logs(state), [...sessions.slice(9), session.path].map(path => basename(path)).sort())
  assert.equal(logs(state, '.log.1').length, 3)
  assert(existsSync(other))
})

test('retention preserves old live logs and prunes them after unlock', t => {
  const state = temp(t)
  const session = sessionLog(state, logName)
  try {
    utimesSync(session.path, 0, 0)
    for (let index = 0; index < 12; index++) sessionLog(state, logName, 4).close()
    assert(existsSync(session.path))
    assert.equal(logs(state).length, 5)
  } finally {
    session.close()
  }
  for (let index = 0; index < 4; index++) sessionLog(state, logName, 4).close()
  assert(!existsSync(session.path))
  assert(!existsSync(session.path.replace(/\.log$/u, '.lock')))
})

test('sessions started at the same instant in one process get distinct logs', t => {
  const state = temp(t)
  const now = new Date(2026, 0, 1)
  const sessions = Array.from({ length: 5 }, () => sessionLog(state, logName, 10, now))
  try {
    assert.equal(new Set(sessions.map(session => session.path)).size, 5)
  } finally {
    for (const session of sessions) session.close()
  }
})

test('retention tolerates a log disappearing during stat', t => {
  const state = temp(t)
  const sessions = oldLogs(state, 6)
  const vanished = sessions[0]
  const newest = sessions.at(-1)
  assert(vanished && newest)
  // A dangling link remains in readdir but has no stat result, like a removed log.
  rmSync(vanished)
  const link = join(dirname(vanished), 'absent.log')
  symlinkSync(link, vanished)
  const session = sessionLog(state, logName, 2)
  session.close()
  assert.deepEqual(logs(state).filter(name => name !== basename(vanished)), [newest, session.path].map(path => basename(path)).sort())
})
