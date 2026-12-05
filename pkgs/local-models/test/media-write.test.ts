import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rename, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { destination, mediaDestination } from '../cache.ts'
import { publicationPath } from '../media-publication.ts'
import { publishPack, withMedia } from '../media-write.ts'
import { atomicJson, mountIdentity } from '../storage.ts'
import { Sync } from '../sync.ts'
import { catalog, digest, entry, file, fixture, model, write } from './fixtures.ts'

async function mediaFixture(t: TestContext) {
  const f = await fixture(t)
  const media = f.sibling('media')
  const scratch = f.sibling('scratch')
  const install = f.sibling('install')
  for (const directory of [media, scratch, install]) await mkdir(directory)
  const identifyMount = async (path: string): Promise<string | undefined> =>
    path === media ? String((await stat(path)).ino) : undefined
  const tier = { freeBytes: 0, modelBelowBytes: 100, maxBytes: 1000 }
  const value = catalog({ alpha: entry([file()], { cacheTier: 'scratch' }) }, {
    stores: { media, scratch, install },
    defaultStore: 'media',
    mountedStores: ['media'],
    cacheTiers: { scratch: { ...tier, store: 'scratch' }, install: { ...tier, store: 'install' } },
  })
  return { f, value, media, scratch, identifyMount, root: f.root }
}

void test('import-only preserves sole and conflicting media copies and makes zero network requests', async t => {
  const { f, value, media, scratch, identifyMount } = await mediaFixture(t)
  const local = file('local.bin')
  const old = file('sole.bin', model, { revision: 'a'.repeat(40) })
  const conflicting = file('different.bin', model, { revision: 'b'.repeat(40) })
  const standalone = { path: 'missing.onnx', target: 'missing.onnx', size: model.length,
    sha256: digest(model), url: 'https://invalid.example/missing.onnx' }
  await write(destination(old, media), 'sole canonical copy')
  await write(destination(conflicting, media), Buffer.alloc(model.length, 37))
  await write(destination(local, scratch), model)
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Import-only issued a network request'))
  const spec = { ...value, entries: {
    local: entry([local]), conflicting: entry([conflicting]), standalone: entry([standalone]),
  } }
  const settings = { ...f.settings, mountIdentity: identifyMount }
  const sync = await Sync.create(spec, undefined, settings)
  assert.equal(await sync.reconcile({ mode: 'import-only', pruneAfter: true }), false)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(await readFile(destination(old, media), 'utf8'), 'sole canonical copy')
  assert.deepEqual(await readFile(destination(conflicting, media)), Buffer.alloc(model.length, 37))
  assert.deepEqual(await readFile(destination(local, media)), model)
  assert(await sync.prune('dry-run', settings.log))
  assert.equal(await sync.prune('apply', settings.log), false)
  assert.equal(await readFile(destination(old, media), 'utf8'), 'sole canonical copy')
  const next = await Sync.create({ ...spec, entries: { local: entry([local]) } }, undefined, settings)
  assert(await next.reconcile({ mode: 'import-only', pruneAfter: true }))
})

void test('packaged media files require digest-linked metadata, including after publication', async t => {
  const { f, root, value, media, identifyMount } = await mediaFixture(t)
  const packaged = { storePath: f.sibling('packaged-shard'), target: 'packaged-shard' }
  await write(packaged.storePath, model)
  const target = mediaDestination(packaged, media)
  await write(target, Buffer.alloc(model.length, 37))
  const sync = await Sync.create(value, undefined, { ...f.settings, mountIdentity: identifyMount })
  await assert.rejects(withMedia({ root, catalog: value, identifyMount }, async writer =>
    sync.cache.obtainMedia(packaged, writer, { label: 'package', mode: 'import-only' })), /preserved for review/u)
  assert.deepEqual(await readFile(target), Buffer.alloc(model.length, 37))
})

void test('an uncommitted publication is recovered without recopying and a changed payload is refused', async t => {
  const { f, root, value, media, scratch, identifyMount } = await mediaFixture(t)
  const shard = file()
  const target = destination(shard, media)
  const stamps = join(root, '.state', 'verified.json')
  const journal = publicationPath(stamps, target)
  const settings = { ...f.settings, mountIdentity: identifyMount }
  const source = destination(shard, scratch)
  await write(source, model)
  const unsaved = await Sync.create(value, undefined, settings)
  await withMedia({ root, catalog: value, identifyMount }, async writer =>
    unsaved.cache.obtainMedia(shard, writer, { label: 'before receipt', mode: 'import-only' }))
  await assert.rejects(stat(stamps), { code: 'ENOENT' })
  assert((await stat(journal)).isFile())
  const inode = (await stat(target)).ino
  await rm(source)
  const resumed = await Sync.create(value, undefined, settings)
  assert(await resumed.reconcile({ mode: 'import-only', pruneAfter: false }), f.logs.join('\n'))
  assert.equal((await stat(target)).ino, inode)
  await assert.rejects(stat(journal), { code: 'ENOENT' })
  assert.deepEqual(await readFile(target), model)

  const second = file('second.bin')
  const changed = destination(second, media)
  await write(destination(second, scratch), model)
  await withMedia({ root, catalog: value, identifyMount }, async writer =>
    resumed.cache.obtainMedia(second, writer, { label: 'before receipt', mode: 'import-only' }))
  const replacement = Buffer.alloc(model.length, 37)
  await write(changed, replacement)
  const retry = await Sync.create(value, undefined, settings)
  await assert.rejects(withMedia({ root, catalog: value, identifyMount }, async writer =>
    retry.cache.obtainMedia(second, writer, { label: 'retry', mode: 'import-only' })), /input changed/u)
  assert.deepEqual(await readFile(changed), replacement)
})

void test('an exact mount spec rejects local root and pinned writes cannot fall through to a replacement', async t => {
  const { f, value, root, media, identifyMount } = await mediaFixture(t)
  assert.equal(await mountIdentity('/', { types: ['nfs4'], source: '192.0.2.7:/models' }), undefined)
  const moved = f.sibling('moved-media')
  await withMedia({ root, catalog: value, identifyMount }, async writer => {
    await rename(media, moved)
    await mkdir(media)
    const directory = await writer.directory.directory('files', 'create')
    try {
      await write(join(directory.path, 'pinned'), model)
      await assert.rejects(writer.verify(), /Media mount changed/u)
    } finally {
      await directory.close()
    }
  })
  assert.deepEqual(await readdir(media), [])
  assert.deepEqual(await readFile(join(moved, 'files', 'pinned')), model)
})

void test('Strata pack publication honors the reserve and refuses redirected or existing destinations', async t => {
  const { f, value, root, media, identifyMount } = await mediaFixture(t)
  const from = f.sibling('pack')
  for (const name of ['experts.bin', 'native_experts.txt', 'source.json', 'tokenizer/vocab.json', 'tokenizer/tokenizer.json'])
    await write(join(from, name), model)
  const target = join(media, 'generated', 'strata', 'alpha', 'a'.repeat(64))
  const options = { root, catalog: value, identifyMount }
  const lowSpace = { ...options, catalog: { ...value, storeReserves: { media: Number.MAX_SAFE_INTEGER } } }
  await assert.rejects(publishPack(lowSpace, from, target), /Insufficient media space/u)
  assert.deepEqual(await readdir(media), [])
  const outside = f.sibling('outside')
  await mkdir(outside)
  await symlink(outside, join(media, 'generated'))
  await assert.rejects(publishPack(options, from, target), /ENOTDIR|ELOOP/u)
  assert.deepEqual(await readdir(outside), [])
  await rename(join(media, 'generated'), join(media, 'old-link'))
  await publishPack(options, from, target)
  await assert.rejects(publishPack(options, from, target), /Existing Strata pack preserved/u)
  assert.deepEqual(await readFile(join(target, 'experts.bin')), model)
})

void test('Basalt packs publish under their own engine and need their own files', async t => {
  const { f, value, root, media, identifyMount } = await mediaFixture(t)
  const options = { root, catalog: value, identifyMount }
  const from = f.sibling('basalt')
  await write(join(from, 'source.json'), model)
  const target = join(media, 'generated', 'basalt', 'alpha', 'a'.repeat(64))
  await assert.rejects(publishPack(options, from, target), /Incomplete Basalt pack/u)
  await write(join(from, 'model.basalt'), model)
  await assert.rejects(publishPack(options, from, join(media, 'generated', 'other', 'alpha', 'a'.repeat(64))),
    /Expected a versioned Strata or Basalt pack/u)
  await assert.rejects(publishPack(options, from, join(media, 'generated', 'basalt', 'missing', 'a'.repeat(64))),
    /Expected a versioned Strata or Basalt pack/u)
  await publishPack(options, from, target)
  await assert.rejects(publishPack(options, from, target), /Existing Basalt pack preserved/u)
  assert.deepEqual(await readFile(join(target, 'model.basalt')), model)
})

void test('the previous verified inode can be reused without reading canonical data again', async t => {
  const { f, value, media, scratch, identifyMount } = await mediaFixture(t)
  const spec = file()
  const path = destination(spec, media)
  await write(path, model)
  const info = await stat(path, { bigint: true })
  await atomicJson(join(scratch, '.state', 'verified.json'), {
    [path]: [path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, digest(model)],
  })
  const sync = await Sync.create(value, undefined, { ...f.settings, mountIdentity: identifyMount })
  assert(await sync.reconcile({ mode: 'import-only', pruneAfter: false }), f.logs.join('\n'))
  assert.deepEqual(f.requests, [])
})
