import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readlink, realpath, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { destination } from '../cache.ts'
import { catalogSchema, split, validate } from '../catalog.ts'
import {
  blob,
  catalog,
  cli,
  deploy,
  digest,
  entry,
  exists,
  file,
  fixture,
  model,
  nextRevision,
  reconcile,
  report,
  revision,
  write,
} from './fixtures.ts'

void test('a bad catalog consumes its sync request and a corrected deployment can enqueue again', async (t) => {
  const f = await fixture(t)
  const marker = join(f.root, '.state/pending')
  await write(join(f.root, 'catalog.json'), '{')
  assert.equal((await cli(f, ['request'])).code, 0)
  assert(await exists(marker))

  const failed = await cli(f, ['sync'])
  assert.equal(failed.code, 2)
  assert.match(failed.err, /Catalog unreadable or invalid/u)
  assert.equal(await exists(marker), false)
  assert.equal(await exists(join(f.root, 'readiness.json')), false)
  assert.equal(f.requests.length, 0)

  await deploy(f.root, catalog())
  await write(blob(f), model)
  assert.equal((await cli(f, ['request'])).code, 0)
  assert(await exists(marker))
  const synced = await cli(f, ['sync'], { HF_HUB_OFFLINE: '1' })
  assert.equal(synced.code, 0, synced.err)
  assert.equal(await exists(marker), false)
  assert((await report(f)).complete)
})

void test('offline repeats, aliases, old Hub layouts and revisions reuse verified content', async (t) => {
  const f = await fixture(t)
  const first = file()
  const legacy = blob(f)
  await write(legacy, model)
  const target = destination(first, f.root)
  const relativeBlob = `../../blobs/${digest(model)}`
  await write(target, '')
  await rm(target)
  await symlink(relativeBlob, target)
  assert(await reconcile(f))
  assert.equal(await readlink(target), relativeBlob)
  const view = await realpath(join(f.root, 'by-name/base'))
  assert(await reconcile(f))
  assert.equal(await realpath(join(f.root, 'by-name/base')), view)
  const second = file('model.bin', model, { revision: nextRevision })
  assert(await reconcile(f, catalog({ renamed: entry([second]) })))
  assert.equal(f.requests.length, 0)
  assert.equal(await realpath(destination(second, f.root)), legacy)
  assert.equal(await exists(destination(first, f.root)), false)
  assert.equal(await exists(join(f.root, 'by-name/base')), false)
})

void test('repairs only missing or damaged files and quarantines corrupt content', async (t) => {
  const f = await fixture(t)
  const second = file('second.bin', Buffer.from('second'))
  f.files.set(second.path, Buffer.from('second'))
  const value = catalog({ base: entry([file(), second]) })
  assert(await reconcile(f, value))
  const secondBlob = blob(f, second)
  await rm(secondBlob)
  f.requests.length = 0
  assert(await reconcile(f, value))
  assert.deepEqual(
    f.requests.map((request) => request.key),
    [second.path],
  )
  await write(blob(f), Buffer.alloc(model.length, 2))
  f.requests.length = 0
  assert(await reconcile(f, value))
  assert.deepEqual(
    f.requests.map((request) => request.key),
    ['model.bin'],
  )
  assert.deepEqual(await readFile(blob(f)), model)
})

void test('a failing update preserves the old revision until the replacement publishes', async (t) => {
  const f = await fixture(t)
  assert(await reconcile(f))
  const old = await realpath(join(f.root, 'by-name/base'))
  const bytes = Buffer.from('new revision')
  const newer = file('new.bin', bytes, { revision: nextRevision })
  const value = catalog({ base: entry([newer]) })
  assert.equal(await reconcile(f, value), false)
  assert.equal(await realpath(join(f.root, 'by-name/base')), old)
  assert.deepEqual(await readFile(join(old, 'model.bin')), model)
  f.files.set(newer.path, bytes)
  assert(await reconcile(f, value))
  assert.equal(await exists(old), false)
  assert.equal(await exists(blob(f)), false)
})

void test('imports verify, preserve their sources and reuse across aliases', async (t) => {
  const f = await fixture(t)
  const original = f.sibling('project.bin')
  await write(original, model)
  const spec = file('model.bin', model, { imports: [original] })
  const options = { hub: { ...f.settings.hub, offline: true } }
  assert(await reconcile(f, catalog({ base: entry([spec]) }), options))
  assert.notEqual((await stat(original)).ino, (await stat(destination(spec, f.root))).ino)
  assert.deepEqual(await readFile(original), model)
  assert(await reconcile(f, catalog({ renamed: entry([spec]) }), options))
  assert.equal(f.requests.length, 0)
  const bad = file('missing.bin', Buffer.from('pinned'), { imports: [original] })
  assert.equal(await reconcile(f, catalog({ bad: entry([bad]) }), options), false)
  assert.equal(await exists(join(f.root, 'by-name/bad')), false)
})

void test('verifies Git object framing and keeps progress when gated files fail', async (t) => {
  const f = await fixture(t, ({ response, key }) => {
    if (key !== 'gated.bin') return false
    response.writeHead(403, { 'X-Error-Code': 'GatedRepo' }).end('private detail')
    return true
  })
  const spec = file()
  delete spec.sha256
  spec.gitSha1 = createHash('sha1').update(`blob ${model.length}\0`).update(model).digest('hex')
  const value = catalog({
    public: entry([spec]),
    gated: entry([file('gated.bin')], { gated: true }),
    missing: entry([file('absent.bin')]),
  })
  assert.equal(await reconcile(f, value), false)
  const { entries } = await report(f)
  assert.equal(entries['public']?.status, 'ready')
  assert.equal(entries['gated']?.status, 'blocked')
  assert.equal(entries['missing']?.status, 'missing')
  assert.match(f.logs.join('\n'), /Sync failed for 2 entries: gated, missing/u)
  assert.doesNotMatch(f.logs.join('\n'), /private detail/u)
  assert.equal(await realpath(destination(spec, f.root)), blob(f, spec))
})

void test('Hub authentication failures report credential hints and bounded HTTP details', async (t) => {
  const token = 'hf_FixtureCredential'
  for (const { code, reason, hubCode, gated, status } of [
    { code: 401, reason: 'Unauthorized', hubCode: 'RepoNotFound', gated: true, status: 'blocked' },
    { code: 403, reason: 'Forbidden', hubCode: undefined, gated: true, status: 'blocked' },
    { code: 401, reason: 'Unauthorized', hubCode: 'RepoNotFound', gated: false, status: 'missing' },
    { code: 403, reason: 'Forbidden', hubCode: 'GatedRepo', gated: false, status: 'blocked' },
    { code: 404, reason: 'Not Found', hubCode: 'EntryNotFound', gated: true, status: 'missing' },
  ]) {
    await t.test(`${code} ${hubCode ?? 'fine-grained token'}, ${gated ? 'gated' : 'public'}`, async (subtest) => {
      const f = await fixture(subtest, ({ response, key }) => {
        if (key === 'model.bin') return false
        if (key === 'private.bin') {
          response.writeHead(302, { Location: '/signature-must-stay-private/redirected.bin' }).end()
          return true
        }
        response
          .writeHead(code, 'upstream reason', hubCode === undefined ? {} : { 'X-Error-Code': hubCode })
          .end(`upstream body ${token}`)
        return true
      })
      const value = catalog({ private: entry([file('private.bin')], { gated }), public: entry([file()]) })
      assert.equal(await reconcile(f, value, { hub: { ...f.settings.hub, token } }), false)
      const { entries } = await report(f)
      assert.equal(entries['public']?.status, 'ready')
      assert.equal(entries['private']?.status, status)
      assert.equal(entries['private'].reason?.includes('Check host credential'), status === 'blocked')

      assert(f.logs.includes(`HttpTransferError: HTTP ${code} ${reason} for fixture/model/private.bin`))
      assert.doesNotMatch(
        f.logs.join('\n'),
        /upstream|hf_FixtureCredential|127\.0\.0\.1|signature-must-stay-private/u,
      )
    })
  }
})

void test('ungated repository 401 without an error code needs an explicit invalid-credential message', async (t) => {
  for (const [errorMessage, blocked] of [
    [undefined, false],
    ['Repository not found hf_UpstreamSecret', false],
    ['Invalid credentials in Authorization header', true],
  ] as const) {
    const f = await fixture(t, ({ response }) => {
      response
        .writeHead(401, errorMessage === undefined ? {} : { 'X-Error-Message': errorMessage })
        .end('untrusted upstream body')
      return true
    })
    assert.equal(await reconcile(f), false)
    const { entries } = await report(f)
    assert.equal(entries['base']?.status, blocked ? 'blocked' : 'missing')
    assert.equal(entries['base'].reason?.includes('Check host credential'), blocked)
    assert(f.logs.includes('HttpTransferError: HTTP 401 Unauthorized for fixture/model/model.bin'))
    assert.doesNotMatch(f.logs.join('\n'), /upstream|hf_UpstreamSecret|Invalid credentials in Authorization header/u)
  }
})

void test('only a valid systemd credential authenticates HTTP requests', async (t) => {
  for (const token of [undefined, '', 'unconfigured', 'HF_TOKEN=fixture', 'hf_SharedFixture']) {
    const f = await fixture(t)
    const credentials = f.sibling('credentials')
    if (token !== undefined) await write(join(credentials, 'hf-token'), token)
    await deploy(
      f.root,
      catalog({
        base: entry([file()]),
        gated: entry([file('private.bin', Buffer.from('gated'))], { gated: true }),
      }),
    )
    const result = await cli(f, ['sync'], {
      CREDENTIALS_DIRECTORY: credentials,
      HF_TOKEN: 'hf_Ignored',
      HF_TOKEN_PATH: join(credentials, 'ignored'),
    })
    assert.equal(result.code, 1, result.err)
    assert.deepEqual(
      f.requests.map((request) => request.authorization),
      Array.from({ length: 2 }, () => (token === 'hf_SharedFixture' ? `Bearer ${token}` : undefined)),
    )
    assert.equal((await report(f)).entries['base']?.status, 'ready')
    assert.doesNotMatch(result.err, /hf_SharedFixture|hf_Ignored|private detail/u)
  }
})

void test('catalog rejects invalid dependencies, paths, base revisions, and stores before transfer', () => {
  const examples = [
    catalog({
      adapter: entry([], { kind: 'adapter', base: 'absent', dependencies: ['absent'], loader: 'PEFT' }),
    }),
    catalog({ a: entry([], { dependencies: ['b'] }), b: entry([], { dependencies: ['a'] }) }),
    catalog({ adapter: entry([], { kind: 'adapter' }) }),
    catalog({ a: entry([file('test', model, { target: '../escape' })]) }),
    catalog({ a: entry([file('test', model, { revision: 'main' })]) }),
    catalog({ a: entry([file('test', model, { repository: '../unsafe' })]) }),
    catalog({ a: entry([file('a'), file('a/b')]) }),
    catalog({ a: entry([], { views: { base: 'other' } }), other: entry() }),
    catalog(undefined, { stores: { relative: 'relative' }, defaultStore: 'relative' }),
    catalog(undefined, { stores: { root: '/valid' }, defaultStore: 'unknown' }),
    catalog(undefined, { stores: { root: '/valid' }, defaultStore: 'root', mountedStores: ['other'] }),
    catalog(undefined, { stores: { root: '/valid' }, defaultStore: 'root', storeReserves: { root: -1 } }),
    catalog({ a: entry([], { store: 'unknown' }) }),
  ]
  for (const value of examples) assert.throws(() => validate(catalogSchema.parse(value)))
  const wrong = catalog({
    base: entry([file()]),
    adapter: entry([], {
      kind: 'adapter',
      base: 'base',
      dependencies: ['base'],
      loader: 'PEFT',
      baseSources: [{ repository: 'fixture/model', revision: nextRevision }],
    }),
  })
  assert.throws(() => validate(catalogSchema.parse(wrong)), /base revision/u)
})

void test('disabled dependencies, compatibility, merged checkpoints and unresolved entries', async (t) => {
  const f = await fixture(t)
  const configuration = Buffer.from('adapter config')
  const adapterFiles = [file('adapter_config.json', configuration), file('adapter_model.safetensors')]
  f.files.set('adapter_model.safetensors', model)
  const value = catalog({
    base: entry([file()], { enabled: false }),
    adapter: entry(adapterFiles, {
      kind: 'adapter',
      base: 'base',
      loader: 'PEFT',
      dependencies: ['base'],
      views: { component: 'base' },
      compatibility: 'validated',
      baseSources: [{ repository: 'fixture/model', revision }],
    }),
    merged: entry([file()], { kind: 'merged-checkpoint' }),
    disabled: entry([], { enabled: false }),
    unresolved: entry([], { unresolved: 'Unavailable provenance' }),
  })
  assert.equal(await reconcile(f, value), false)
  assert.equal(await exists(join(f.root, 'by-name/adapter')), false)
  assert.equal((await report(f)).entries['adapter']?.consumerReady, false)
  f.files.set('adapter_config.json', configuration)
  assert(await reconcile(f, value))
  const { entries, complete } = await report(f)
  assert.equal(entries['adapter']?.status, 'ready')
  assert.equal(entries['adapter'].consumerReady, false)
  assert.equal(entries['merged']?.status, 'ready')
  assert.equal(entries['disabled'], undefined)
  assert.equal(entries['unresolved']?.status, 'unresolved')
  assert.equal(complete, false)
  assert.deepEqual(await readFile(join(f.root, 'by-name/adapter/component/model.bin')), model)
  const { consumer, retained } = split(value)
  assert.equal(consumer.entries['base']?.enabled, true)
  assert.equal(retained.entries['disabled']?.enabled, false)
  assert.equal(retained.generation, consumer.generation)
})

void test('unfinished pipeline updates preserve old dependency views', async (t) => {
  const f = await fixture(t)
  const value = catalog({
    base: entry([file()]),
    other: entry([file()]),
    pipeline: entry([], {
      kind: 'pipeline',
      dependencies: ['base', 'other'],
      views: { base: 'base', other: 'other' },
    }),
  })
  assert(await reconcile(f, value))
  const old = await realpath(join(f.root, 'by-name/pipeline/base'))
  const changed = catalog({
    ...value.entries,
    base: entry([file('model.bin', model, { revision: nextRevision })]),
    other: entry([], { unresolved: 'New source unverified' }),
  })
  assert(await reconcile(f, changed))
  assert.notEqual(await realpath(join(f.root, 'by-name/base')), old)
  assert.equal(await realpath(join(f.root, 'by-name/pipeline/base')), old)
  assert.equal((await report(f)).entries['pipeline']?.status, 'unresolved')
})
