import assert from 'node:assert/strict'
import { mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import type { Entry } from '../catalog.ts'
import { selectModels } from '../tier-cache.ts'
import { blob, catalog, cli, deploy, entry, file, fixture, model, reconcile, write } from './fixtures.ts'

function sample(name: string, overrides: Partial<Entry> = {}): Entry {
  return entry([file('model.bin', model, { target: `${name}.bin` })], overrides)
}

async function tiers(t: TestContext, options: { external?: number; install?: number } = {}) {
  let mediaMounted = true
  let checksUntilOffline: number | undefined
  const f = await fixture(t)
  const stores = { media: f.sibling('media'), external: f.sibling('external'), install: f.sibling('install') }
  for (const path of Object.values(stores)) await mkdir(path)
  const legacy = f.sibling('legacy')
  const retainedBytes = Buffer.from('retained bytes')
  const retained = file('retained.bin', retainedBytes)
  const copyOptions = { freeBytes: 0, modelBelowBytes: 100 }
  const value = catalog({
    alpha: sample('alpha'),
    beta: sample('beta'),
    pinned: sample('pinned', { cachePinned: true, cacheTier: 'external' }),
    giant: entry([file('giant.bin', Buffer.alloc(100))]),
    retained: entry([retained], { enabled: false }),
  }, {
    stores: { ...stores, legacy },
    defaultStore: 'media',
    mountedStores: ['media'],
    cacheTiers: {
      external: { ...copyOptions, store: 'external', maxBytes: options.external ?? 100 },
      install: { ...copyOptions, store: 'install', maxBytes: options.install ?? 100, modelBelowBytes: 50 },
    },
  })
  f.files.set('giant.bin', Buffer.alloc(100))
  await write(blob(f, retained, legacy), retainedBytes)
  const identifyMount = async (path: string): Promise<string | undefined> => {
    if (path !== stores.media) return undefined
    if (checksUntilOffline !== undefined) {
      checksUntilOffline -= 1
      if (checksUntilOffline <= 0) mediaMounted = false
    }
    return mediaMounted ? String((await stat(path)).ino) : undefined
  }
  await deploy(f.root, value)
  assert.equal(await reconcile(f, value, { mountIdentity: identifyMount }), true, f.logs.join('\n'))
  const retainedMediaPath = join(stores.media, 'huggingface', 'models--fixture--model', 'snapshots',
    retained.revision, retained.path)
  assert.equal(await readFile(retainedMediaPath, 'utf8'), retainedBytes.toString())

  const acquire = async (alias: string) => selectModels(f.root, value, { aliases: [alias] }, identifyMount)
  const load = async (alias: string): Promise<string> => {
    const selection = await acquire(alias)
    try {
      const path = selection.paths.get(alias)
      assert(path !== undefined)
      return path
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  }
  return {
    f, stores, acquire, load,
    acquireMany: async (aliases: readonly string[]) => selectModels(f.root, value, { aliases }, identifyMount),
    acquireGenerated: async (path: string) =>
      selectModels(f.root, value, { aliases: [], generated: path }, identifyMount),
    unmount: (): void => { mediaMounted = false },
    unmountAfter: (checks: number): void => { checksUntilOffline = checks },
  }
}

for (const aliases of [['alpha', 'beta'], ['beta', 'alpha']]) {
  void test(`one request protects all its models in order ${aliases.join(',')}`, async t => {
    const { f, stores, load, acquireMany } = await tiers(t, { external: 10, install: 1 })
    await load('beta')
    const selection = await acquireMany(aliases)
    try {
      const alpha = selection.paths.get('alpha')
      const beta = selection.paths.get('beta')
      assert(alpha?.startsWith(join(f.root, 'views')) === true)
      assert(beta?.startsWith(stores.external) === true)
      assert.equal(await readFile(join(beta, 'beta.bin'), 'utf8'), model.toString())
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  })
}

void test('a failing install copy and an unrelated malformed manifest leave the external hit usable', async t => {
  const { f, stores, load } = await tiers(t)
  const external = await load('alpha')
  const bin = f.sibling('bin')
  await mkdir(bin)
  await writeFile(join(bin, 'rsync'), `#!${process.execPath}\nprocess.exitCode = 23\n`, { mode: 0o755 })
  const path = process.env['PATH']
  process.env['PATH'] = `${bin}:${path ?? ''}`
  try {
    assert.equal(await load('alpha'), external)
  } finally {
    if (path === undefined) delete process.env['PATH']
    else process.env['PATH'] = path
  }
  await write(join(stores.install, 'tier-cache', 'unrelated', 'manifest.json'), '{')
  assert.equal(await load('alpha'), external)
})

void test('missing cached bytes and a redirected cache directory fall back to media', async t => {
  const { f, load, stores } = await tiers(t)
  const external = await load('alpha')
  await rm(join(external, 'alpha.bin'))
  const source = await load('alpha')
  assert(source.startsWith(join(f.root, 'views')))
  assert.equal(await readFile(join(source, 'alpha.bin'), 'utf8'), model.toString())
  const outside = f.sibling('elsewhere')
  await mkdir(outside)
  const cache = join(stores.external, 'tier-cache')
  await rm(cache, { recursive: true })
  await symlink(outside, cache)
  assert((await load('beta')).startsWith(join(f.root, 'views')))
  assert.deepEqual(await readdir(outside), [])
})

void test('abandoned stages and interrupted eviction keep their cache allocation', async t => {
  const { f, stores, load } = await tiers(t, { external: model.length * 2, install: 1 })
  const warm = await load('alpha')
  const cache = join(stores.external, 'tier-cache')
  const trash = join(cache, '.discard-interrupted')
  await rename(dirname(warm), trash)
  const residue = join(cache, '.stage-interrupted', 'model', 'partial.bin')
  await write(residue, model)
  assert((await load('beta')).startsWith(join(f.root, 'views')))
  assert.deepEqual(await readFile(residue), model)
  assert.deepEqual(await readFile(join(trash, 'model', 'alpha.bin')), model)
  // Remove only the fixture paths to check that the same request admits after capacity becomes available.
  await rm(trash, { recursive: true })
  await rm(dirname(dirname(residue)), { recursive: true })
  assert((await load('beta')).startsWith(stores.external))
})

void test('read-only discovery finds a warm alias with a broken mutable alias and leaves state untouched', async t => {
  const { f, load } = await tiers(t)
  const external = await load('alpha')
  const alias = join(f.root, 'by-name', 'alpha')
  await rm(alias)
  await symlink(f.sibling('unavailable'), alias)
  const usage = join(f.root, '.state', 'tier-usage.json')
  const previous = await readFile(usage, 'utf8')
  const found = await cli(f, ['probe', 'alpha'])
  assert.equal(found.code, 0, found.err)
  assert.equal(found.out.trim(), external)
  assert.equal(await readFile(usage, 'utf8'), previous)
  assert.equal(await readlink(alias), f.sibling('unavailable'))
})

void test('first load fills external, reuse promotes, and the cached CLI works with media offline', async t => {
  const { f, stores, load, unmount } = await tiers(t)
  assert((await load('alpha')).startsWith(stores.external))
  unmount()
  assert((await load('alpha')).startsWith(stores.install))
  assert((await readlink(join(f.root, 'by-name', 'alpha'))).startsWith(stores.install))
  const result = await cli(f, ['run', 'alpha', '--', process.execPath, '-e',
    'process.stdout.write(require("node:fs").readFileSync(process.env.MODEL_LOAD_ROOT + "/alpha/alpha.bin"))'])
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, model.toString())
  const usage = await readFile(join(f.root, '.state', 'tier-usage.json'), 'utf8')
  const failed = await cli(f, ['run', 'giant', '--', process.execPath, '-e', 'process.stdout.write("unexpected")'])
  assert.equal(failed.code, 2)
  assert.match(failed.err, /Media store .* is unavailable for giant/u)
  assert.equal(failed.out, '')
  assert.equal(await readFile(join(f.root, '.state', 'tier-usage.json'), 'utf8'), usage)
})

void test('external evicts a colder copy only after its lease ends and preserves pins', async t => {
  const { f, stores, acquire, load } = await tiers(t, { external: 20 })
  assert((await load('pinned')).startsWith(stores.external))
  const leased = await acquire('alpha')
  try {
    assert((await load('beta')).startsWith(join(f.root, 'views')))
    assert((await load('pinned')).startsWith(stores.external))
  } finally {
    for (const lease of leased.leases) await lease.close()
  }
  assert((await load('beta')).startsWith(stores.external))
  assert((await readlink(join(f.root, 'by-name', 'alpha'))).startsWith(join(f.root, 'views')))
  assert.equal((await readdir(join(stores.external, 'tier-cache'))).length, 2)
})

void test('install pressure demotes to a complete external copy', async t => {
  const { f, stores, load } = await tiers(t, { install: 10 })
  await load('alpha')
  assert((await load('alpha')).startsWith(stores.install))
  await load('beta')
  await load('beta')
  assert((await load('beta')).startsWith(stores.install))
  const alpha = await readlink(join(f.root, 'by-name', 'alpha'))
  assert(alpha.startsWith(stores.external))
  assert.equal(await readFile(join(alpha, 'alpha.bin'), 'utf8'), model.toString())
})

void test('strict size limits, disk headroom and legacy install data count toward admission', async t => {
  const { f, stores, load } = await tiers(t, { install: 100 })
  await write(join(stores.install, 'huggingface', 'legacy'), model)
  assert((await load('giant')).startsWith(join(f.root, 'views')))
  assert((await load('alpha')).startsWith(stores.external))
  assert((await load('alpha')).startsWith(stores.external))
  await rm(join(stores.install, 'huggingface'), { recursive: true })
  assert((await load('alpha')).startsWith(stores.install))
})

void test('a media mount lost during staging preserves the previous cached copy', async t => {
  const { f, stores, load, unmountAfter } = await tiers(t, { external: 10 })
  const previous = await load('alpha')
  unmountAfter(3)
  await assert.rejects(load('beta'), /Media store .* is unavailable for beta/u)
  assert.equal(await readFile(join(previous, 'alpha.bin'), 'utf8'), model.toString())
  assert.equal(await readlink(join(f.root, 'by-name', 'alpha')), previous)
  assert.equal((await readdir(join(stores.external, 'tier-cache'))).length, 1)
})

void test('an open file also protects an existing cache copy', async t => {
  const { f, stores, load } = await tiers(t, { external: 10 })
  const previous = await load('alpha')
  const fd = await open(join(previous, 'alpha.bin'))
  try {
    assert((await load('beta')).startsWith(join(f.root, 'views')))
  } finally {
    await fd.close()
  }
  assert((await load('beta')).startsWith(stores.external))
})

void test('generated packs are cached externally and launch offline from the external copy', async t => {
  const { f, stores, acquireGenerated, unmount } = await tiers(t)
  const pack = join(stores.media, 'generated', 'strata', 'pinned', 'a'.repeat(64))
  await write(join(pack, 'experts.bin'), model)
  const selected = await acquireGenerated(pack)
  try {
    assert(selected.paths.get('strata-pack-pinned')?.startsWith(stores.external) === true)
  } finally {
    for (const lease of selected.leases) await lease.close()
  }
  unmount()
  const result = await cli(f, ['run', '--generated', pack, '--', process.execPath, '-e',
    'process.stdout.write(require("node:fs").readFileSync(process.env.MODEL_GENERATED_PATH + "/experts.bin"))'])
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, model.toString())
})
