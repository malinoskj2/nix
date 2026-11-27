import assert from 'node:assert/strict'
import { cp, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { test } from 'node:test'

import { destination } from '../cache.ts'
import { blob, catalog, entry, exists, file, fixture, reconcile, report } from './fixtures.ts'
import type { Fixture } from './fixtures.ts'

const weights = Buffer.from('flash-next weights')
const draft = Buffer.from('mtp draft')

function specs() {
  return [
    file('weights.gguf', weights, { repository: 'fixture/flash-next' }),
    file('mtp/draft.bin', draft, { repository: 'fixture/flash-next-draft' }),
  ]
}

function layout(f: Fixture, store: 'install' | 'media') {
  const [first, second] = specs()
  assert(first && second)
  const install = f.sibling('install')
  const media = f.sibling('media')
  const value = catalog(
    { base: entry([file()]), flash: entry([first, second], { store }) },
    {
      stores: { root: f.root, install, media },
      defaultStore: 'root',
      mountedStores: ['media'],
    },
  )
  return { value, install, media, first, second }
}

async function fakeMount(path: string): Promise<string> {
  const identity = await stat(path, { bigint: true })
  return `${identity.dev}:${identity.ino}`
}

async function tree(path: string): Promise<string[]> {
  const found: string[] = []
  async function walk(directory: string): Promise<void> {
    for (const node of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const full = join(directory, node.name)
      found.push(relative(path, full))
      if (node.isDirectory()) await walk(full)
    }
  }
  await walk(path)
  return found.sort()
}

function withoutSnapshots(paths: readonly string[]): string[] {
  return paths.filter((path) => !path.includes('/snapshots'))
}

async function bothStores(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t)
  const { value, install, media, first, second } = layout(f, 'install')
  f.files.set(first.path, weights)
  f.files.set('draft.bin', draft)
  await mkdir(media)
  assert(await reconcile(f, value, { mountIdentity: fakeMount }), f.logs.join('\n'))
  await cp(join(install, 'huggingface'), join(media, 'huggingface'), { recursive: true, verbatimSymlinks: true })
  const moved = layout(f, 'media').value
  return { f, install, media, first, second, moved, value }
}

void test('with both copies present the move fetches nothing, publishes the media alias and prunes only the local snapshot links', async (t) => {
  const { f, install, media, first, second, moved } = await bothStores(t)
  assert.equal(f.requests.length, 3, 'only the initial install-store download fetched anything')
  assert(await exists(blob(f, first, media)) && (await exists(blob(f, second, media))))

  f.requests.length = 0
  const before = { install: await tree(install), media: await tree(media) }
  assert(await reconcile(f, moved, { mountIdentity: fakeMount }))
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await tree(media), before.media)
  assert.deepEqual(await tree(install), withoutSnapshots(before.install))
  assert.deepEqual((await tree(install)).filter((path) => path.includes('/blobs/')).length, 2)

  assert.equal(await realpath(join(f.root, 'by-name/flash/weights.gguf')), blob(f, first, media))
  assert.equal(await realpath(join(f.root, 'by-name/flash/mtp/draft.bin')), blob(f, second, media))
  assert.equal((await report(f)).entries['flash']?.store, 'media')
  assert.deepEqual(await readFile(join(f.root, 'by-name/flash/weights.gguf')), weights)
})

void test('the local copy is not refetched or reimported after its snapshot is removed', async (t) => {
  const { f, install, media, first, moved } = await bothStores(t)
  await reconcile(f, moved, { mountIdentity: fakeMount })
  f.requests.length = 0
  await rm(join(install, 'huggingface'), { recursive: true, force: true })
  assert(await reconcile(f, moved, { mountIdentity: fakeMount }))
  assert.equal(f.requests.length, 0)
  assert.equal(await exists(destination(first, install)), false)
  assert.equal(await exists(join(install, 'huggingface')), false)
  assert(await exists(blob(f, first, media)))
})

void test('an unreachable media store publishes nothing new and deletes nothing', async (t) => {
  const { f, install, media, first, moved } = await bothStores(t)
  const alias = await realpath(join(f.root, 'by-name/flash'))
  const detached = f.sibling('detached')
  await rename(media, detached)
  f.requests.length = 0
  const before = { install: await tree(install), media: await tree(detached) }
  assert.equal(await reconcile(f, moved, { mountIdentity: fakeMount }), false)
  assert.equal(await exists(media), false)
  assert.equal(f.requests.length, 0)
  assert.equal((await report(f)).entries['flash']?.status, 'missing')
  assert.deepEqual(await tree(install), before.install)
  assert.deepEqual(await tree(detached), before.media)
  assert.equal(await realpath(join(f.root, 'by-name/flash')), alias)
  assert(await exists(destination(first, install)))
  assert((await readFile(join(f.root, 'by-name/flash/weights.gguf'))).equals(weights))
})

void test('an unreachable media store with no published alias publishes none and prunes only the local snapshot links', async (t) => {
  const { f, install, media, moved } = await bothStores(t)
  await rm(join(f.root, 'by-name/flash'))
  await rm(join(f.root, 'views/flash'), { recursive: true })
  await rename(media, f.sibling('detached'))
  const before = await tree(install)
  assert.equal(await reconcile(f, moved, { mountIdentity: fakeMount }), false)
  assert.equal(await exists(join(f.root, 'by-name/flash')), false)
  assert.equal(await exists(media), false)
  assert.deepEqual(await tree(install), withoutSnapshots(before))
})
