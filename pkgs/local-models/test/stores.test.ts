import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, rename, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { Cache, destination } from '../cache.ts'
import type { ModelFile } from '../catalog.ts'
import { Stores } from '../storage.ts'
import { blob, catalog, entry, exists, file, fixture, model, reconcile, report, write } from './fixtures.ts'

function layout(root: string, install: string, options: { mounted?: boolean; reserve?: bigint } = {}) {
  const voice = file('voice.bin', Buffer.from('voice'), { repository: 'fixture/voice' })
  const value = catalog(
    { base: entry([file()]), voice: entry([voice], { store: 'install' }) },
    {
      stores: { root, install },
      defaultStore: 'root',
      ...(options.mounted ? { mountedStores: ['install'] } : {}),
      ...(options.reserve !== undefined ? { storeReserves: { install: options.reserve } } : {}),
    },
  )
  return { value, voice }
}

void test('entries use their selected store and can move offline', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('install')
  const { value, voice } = layout(f.root, install)
  f.files.set(voice.path, Buffer.from('voice'))
  assert(await reconcile(f, value))
  assert.equal((await report(f)).entries['voice']?.store, 'install')
  assert.equal(await realpath(join(f.root, 'by-name/voice/voice.bin')), blob(f, voice, install))
  assert.equal(await realpath(join(f.root, 'by-name/base/model.bin')), blob(f))
  f.requests.length = 0
  const moved = { ...value, entries: { base: entry([file()]), voice: entry([voice], { store: 'root' }) } }
  assert(await reconcile(f, moved, { hub: { ...f.settings.hub, offline: true } }))
  assert.deepEqual(await readFile(join(f.root, 'by-name/voice/voice.bin')), Buffer.from('voice'))
  assert.notEqual(await realpath(join(f.root, 'by-name/voice/voice.bin')), blob(f, voice, install))
  assert.equal(await exists(destination(voice, install)), false)
  assert.deepEqual(await readFile(blob(f, voice, install)), Buffer.from('voice'))
  assert.equal(f.requests.length, 0)
})

void test('unavailable and absent network stores are never created or pruned', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('network')
  const { value, voice } = layout(f.root, install, { mounted: true })
  assert.equal(await reconcile(f, value), false)
  assert.equal(await exists(install), false)
  const leftover = blob(f, voice, install)
  await write(leftover, Buffer.from('voice'))
  assert.equal(await reconcile(f, value), false)
  const { entries } = await report(f)
  assert.equal(entries['base']?.status, 'ready')
  assert.equal(entries['voice']?.status, 'missing')
  assert(await reconcile(f, { ...value, entries: { base: entry([file()]) } }))
  assert(await exists(leftover))
  assert.equal(f.requests.length, 1)
})

void test('unavailable ordinary stores leave healthy stores alone', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('ordinary')
  const { value } = layout(f.root, install)
  await write(install, 'not a directory')
  assert.equal(await reconcile(f, value), false)
  assert.equal((await report(f)).entries['base']?.status, 'ready')
  assert.equal((await report(f)).entries['voice']?.status, 'missing')
  assert.equal(await readFile(install, 'utf8'), 'not a directory')
})

async function fakeMount(path: string): Promise<string> {
  const identity = await stat(path, { bigint: true })
  return `${identity.dev}:${identity.ino}`
}

void test('available mount syncs and a replacement during HTTP is not used', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('mount')
  const detached = f.sibling('detached')
  const { value, voice } = layout(f.root, install, { mounted: true })
  await mkdir(install)
  f.files.set(voice.path, Buffer.from('voice'))
  assert(await reconcile(f, value, { mountIdentity: fakeMount }))
  const second = file('update.bin', Buffer.from('new'))
  f.files.set(second.path, Buffer.from('new'))
  const call = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    await rename(install, detached)
    await mkdir(install)
    return call(url, options)
  })
  const updated = { ...value, entries: { base: entry([file()]), voice: entry([second], { store: 'install' }) } }
  assert.equal(await reconcile(f, updated, { mountIdentity: fakeMount }), false)
  assert.equal(await exists(destination(second, install)), false)
  assert.equal((await report(f)).entries['voice']?.status, 'missing')
})

void test('a swapped mount after availability is refused before making a request', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('mount')
  const { value, voice } = layout(f.root, install, { mounted: true })
  f.files.set(voice.path, Buffer.from('voice'))
  await mkdir(install)
  const available = Stores.prototype.available
  t.mock.method(Stores.prototype, 'available', async function (this: Stores, path: string) {
    const result = await available.call(this, path)
    if (path === install) {
      await rename(install, f.sibling('detached'))
      await mkdir(install)
    }
    return result
  })
  assert.equal(await reconcile(f, value, { mountIdentity: fakeMount }), false)
  assert.deepEqual(
    f.requests.map((request) => request.key),
    ['model.bin'],
  )
  assert.equal(await exists(join(f.root, 'by-name/voice')), false)
})

void test('pruning leaves a mount replaced after planning alone', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('mount')
  const { value, voice } = layout(f.root, install, { mounted: true })
  await mkdir(install)
  f.files.set(voice.path, Buffer.from('voice'))
  assert(await reconcile(f, value, { mountIdentity: fakeMount }))
  const after = { ...value, entries: { base: entry([file()]) } }
  assert.equal(
    await reconcile(f, after, {
      mountIdentity: fakeMount,
      beforeRemoval: async () => {
        await rename(install, f.sibling('detached'))
        await mkdir(install)
        await write(blob(f, voice, install), Buffer.from('replacement'))
      },
    }),
    false,
  )
  assert.equal(await readFile(blob(f, voice, install), 'utf8'), 'replacement')
})

void test('unreadable imports are skipped while unreadable targets remain fatal', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('install')
  const { value } = layout(f.root, install)
  await mkdir(install)
  const valid = Cache.prototype.valid
  t.mock.method(
    Cache.prototype,
    'valid',
    async function (this: Cache, path: string, spec: ModelFile, label: string) {
      if (path.startsWith(`${install}/`)) throw new Error('Fixture I/O error')
      return valid.call(this, path, spec, label)
    },
  )
  assert.equal(await reconcile(f, value), false)
  const { entries } = await report(f)
  assert.equal(entries['base']?.status, 'ready')
  assert.equal(entries['voice']?.status, 'missing')
  assert(f.logs.some((log) => log.startsWith('import: skipped unreadable')))
})

void test('store reserve checks happen before transfer', async (t) => {
  const f = await fixture(t)
  const install = f.sibling('install')
  const { value, voice } = layout(f.root, install, { reserve: 1n << 60n })
  f.files.set(voice.path, Buffer.from('voice'))
  const gated = { ...value, entries: { ...value.entries, voice: entry([voice], { store: 'install', gated: true }) } }
  const partial = `${blob(f, voice, install)}.incomplete`
  await write(partial, 'voi')
  assert.equal(await reconcile(f, gated), false)
  assert.deepEqual(
    f.requests.map((request) => request.key),
    ['model.bin'],
  )
  assert.equal((await report(f)).entries['voice']?.status, 'missing')
  assert.doesNotMatch(f.logs.join('\n'), /Check host credential/u)
  assert.equal(await readFile(partial, 'utf8'), 'voi')
  assert.deepEqual(await readFile(blob(f)), model)
})

void test('shared directory symlinks outside managed stores cannot be pruned', async (t) => {
  const f = await fixture(t)
  assert(await reconcile(f))
  const path = f.sibling('outside')
  await write(join(path, 'external.bin'), 'keep')
  await symlink(path, join(f.root, 'huggingface/models--unmanaged--folder'))
  assert(await reconcile(f, catalog({ keep: entry() })))
  assert.equal(await readFile(join(path, 'external.bin'), 'utf8'), 'keep')
})
