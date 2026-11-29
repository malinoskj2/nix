import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { open, readFile, readdir, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { Cache, destination } from '../cache.ts'
import type { ModelFile } from '../catalog.ts'
import { HttpTransferError, remoteUrl, transferFile, Watch } from '../transfer.ts'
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
  reconcile,
  report,
  until,
  write,
} from './fixtures.ts'

void test('Hub resumes a legacy partial, skips offline files, and selectively repairs', async (t) => {
  const f = await fixture(t)
  const second = file('second.bin')
  f.files.set(second.path, model)
  await deploy(f.root, catalog({ fixture: entry([file(), second]) }))
  const partial = `${blob(f)}.incomplete`
  await write(partial, model.subarray(0, 3))
  const first = await cli(f, ['sync'])
  assert.equal(first.code, 0, first.err)
  // Give the second file a different digest to require a separate request when repaired.
  const changed = file('second.bin', Buffer.from('other bytes'))
  f.files.set(changed.path, Buffer.from('other bytes'))
  await deploy(f.root, catalog({ fixture: entry([file(), changed]) }))
  assert.equal((await cli(f, ['sync'])).code, 0)
  assert.equal(f.requests[0]?.offset, 3)
  assert.equal(await exists(partial), false)
  f.requests.length = 0
  assert.equal((await cli(f, ['sync'], { HF_HUB_OFFLINE: '1' })).code, 0)
  assert.equal(f.requests.length, 0)
  await write(blob(f, changed), 'bad')
  assert.equal((await cli(f, ['sync'])).code, 0)
  assert.deepEqual(
    f.requests.map((request) => request.key),
    ['second.bin'],
  )
  assert.deepEqual(await readFile(blob(f)), model)
})

void test('transient disconnect resumes without losing bytes already written', async (t) => {
  let interrupted = false
  const f = await fixture(t, ({ response }) => {
    if (interrupted) return false
    interrupted = true
    response.writeHead(200, { 'Content-Length': model.length })
    response.write(model.subarray(0, 4))
    const timer = setTimeout(() => {
      response.destroy()
    }, 125)
    response.once('close', () => {
      clearTimeout(timer)
    })
    return true
  })
  assert(await reconcile(f))
  assert.deepEqual(
    f.requests.map((request) => request.offset),
    [0, 4],
  )
  assert.deepEqual(await readFile(blob(f)), model)
})

void test('HTTP streams a 103 GiB shard and resumes its sparse partial at a large offset', async (t) => {
  const size = 110_595_290_592
  const prefix = Buffer.from('GGUF')
  const tail = Buffer.from('end of shard')
  const resumeAt = size - tail.length
  let disconnect = (): void => assert.fail('The initial response did not start')
  const f = await fixture(t, ({ response, offset }) => {
    if (offset === 0) {
      response.writeHead(200, { 'Content-Length': size })
      response.write(prefix)
      disconnect = () => {
        response.destroy()
      }
    } else if (offset === resumeAt) {
      response.writeHead(206, {
        'Content-Length': tail.length,
        'Content-Range': `bytes ${resumeAt}-${size - 1}/${size}`,
      }).end(tail)
    } else {
      response.writeHead(403).end()
    }
    return true
  })
  const shard = file('large.gguf', prefix, { size })
  const partial = `${blob(f, shard)}.incomplete`
  const transfer = {
    url: remoteUrl(shard, f.endpoint),
    partial,
    size,
    verifyStore: async () => {
      assert((await stat(f.root)).isDirectory())
    },
  }
  await assert.rejects(
    transferFile(transfer, (bytes) => {
      if (f.requests.length === 1 && bytes === prefix.length) disconnect()
    }),
    { name: HttpTransferError.name, status: 403 },
  )
  assert.deepEqual(await readFile(partial), prefix)

  await truncate(partial, resumeAt)
  await transferFile(transfer, () => undefined)
  await transferFile(transfer, () => undefined)
  assert.deepEqual(
    f.requests.map(({ offset }) => offset),
    [0, prefix.length, resumeAt],
  )

  await using handle = await open(partial)
  assert.equal((await handle.stat()).size, size)
  assert.deepEqual((await handle.read(Buffer.alloc(prefix.length), 0, prefix.length, 0)).buffer, prefix)
  assert.deepEqual((await handle.read(Buffer.alloc(tail.length), 0, tail.length, resumeAt)).buffer, tail)
})

void test('ignored Range truncates deliberately, while a malformed partial response preserves bytes', async (t) => {
  let sendInvalid = true
  const f = await fixture(t, ({ response, offset }) => {
    assert.equal(offset, 3)
    response.writeHead(sendInvalid ? 206 : 200, { 'Content-Length': model.length })
    response.end(model)
    return true
  })
  const partial = `${blob(f)}.incomplete`
  await write(partial, model.subarray(0, 3))
  assert.equal(await reconcile(f), false)
  assert.deepEqual(await readFile(partial), model.subarray(0, 3))
  sendInvalid = false
  assert(await reconcile(f))
  assert.deepEqual(await readFile(blob(f)), model)
})

void test('cross-origin Hub redirects retain Range and remove authorization', async (t) => {
  const cdn = await fixture(t)
  const f = await fixture(t, ({ response }) => {
    response.writeHead(302, { Location: new URL('/model.bin', cdn.endpoint).href }).end()
    return true
  })
  await write(`${blob(f)}.incomplete`, model.subarray(0, 3))
  assert(await reconcile(f, catalog(), { hub: { ...f.settings.hub, token: 'hf_FixtureRedirect' } }))
  assert.equal(f.requests[0]?.authorization, 'Bearer hf_FixtureRedirect')
  assert.deepEqual(cdn.requests, [{ key: 'model.bin', offset: 3, authorization: undefined }])
})

void test('fully downloaded partials verify before publication and wrong bytes are quarantined', async (t) => {
  const f = await fixture(t)
  await write(`${blob(f)}.incomplete`, model)
  assert(await reconcile(f))
  assert.equal(f.requests.length, 0)
  const bad = file('bad.bin', Buffer.alloc(model.length, 2))
  f.files.set(bad.path, model)
  assert.equal(await reconcile(f, catalog({ wrong: entry([bad]), good: entry([file()]) })), false)
  assert.equal(await exists(destination(bad, f.root)), false)
  assert(
    (await readdir(join(f.root, 'huggingface/models--fixture--model/blobs'))).some((name) =>
      name.startsWith(`${digest(Buffer.alloc(model.length, 2))}.incomplete.damaged-`),
    ),
  )
})

void test('standalone resume, verification and quarantine use the same staged transfer path', async (t) => {
  const f = await fixture(t)
  const standalone = {
    url: 'https://fixture.invalid/model.bin',
    path: 'model.bin',
    target: 'model.bin',
    size: model.length,
    sha256: digest(model),
  }
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, 'https://fixture.invalid')
    return realFetch(new URL(url.pathname, f.endpoint), options)
  })
  const target = destination(standalone, f.root)
  await write(`${target}.part`, model.subarray(0, 3))
  const realValid = Cache.prototype.valid
  t.mock.method(
    Cache.prototype,
    'valid',
    async function (this: Cache, path: string, file: ModelFile, label: string) {
      if (path === `${target}.part` && (await readFile(path)).length === model.length) await delay(1100)
      return realValid.call(this, path, file, label)
    },
  )
  const watch = new Watch({
    stallMs: 1000,
    progressMs: 500,
    log: () => undefined,
    onStall: () => {
      assert.fail('Transfer watchdog remained active during verification')
    },
  })
  assert(await reconcile(f, catalog({ base: entry([standalone]) }), { watch }))
  assert.deepEqual(
    f.requests.map((item) => item.offset),
    [3],
  )
  assert.deepEqual(await readFile(target), model)
  assert.equal(await exists(`${target}.part`), false)
})

void test('standalone keeps its partial until a full response to a Range request is verified', async (t) => {
  const content = Buffer.from('standalone data that takes more than one response to download')
  const prefix = content.subarray(0, 36)
  let mode: 'interrupt' | 'corrupt' | 'valid' = 'interrupt'
  const f = await fixture(t, ({ response }) => {
    if (mode === 'interrupt' && f.requests.length > 1) {
      response.writeHead(403).end()
      return true
    }
    response.writeHead(200, { 'Content-Length': content.length })
    if (mode === 'interrupt') {
      response.write(Buffer.from('other'))
      const timer = setTimeout(() => {
        response.destroy()
      }, 125)
      response.once('close', () => {
        clearTimeout(timer)
      })
    } else {
      response.end(mode === 'valid' ? content : Buffer.alloc(content.length))
    }
    return true
  })
  const standalone = {
    url: 'https://fixture.invalid/model.bin',
    path: 'model.bin',
    target: 'model.bin',
    size: content.length,
    sha256: digest(content),
  }
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) =>
    realFetch(new URL(url.pathname, f.endpoint), options),
  )
  const target = destination(standalone, f.root)
  const partial = `${target}.part`
  const value = catalog({ base: entry([standalone]) })
  await write(partial, prefix)

  assert.equal(await reconcile(f, value), false)
  assert.deepEqual(await readFile(partial), prefix)
  assert.equal(await exists(target), false)

  mode = 'corrupt'
  assert.equal(await reconcile(f, value), false)
  assert.deepEqual(await readFile(partial), prefix)
  assert.equal(await exists(target), false)

  mode = 'valid'
  assert(await reconcile(f, value))
  assert.deepEqual(await readFile(target), content)
  assert.equal(await exists(partial), false)
  assert.deepEqual(
    f.requests.map(({ offset }) => offset),
    [36, 36, 36, 36],
  )
})

void test('watch logs progress, expires during a hung measurement, and stops on completion', async () => {
  const logs: string[] = []
  const log = (message: string): void => {
    logs.push(message)
  }
  let stall: () => void = () => assert.fail('Unexpected stall')
  const watch = new Watch({
    progressMs: 20,
    stallMs: 100,
    log,
    onStall: () => {
      stall()
    },
  })
  await watch.run('short', 10, async (progress) => {
    progress(10)
    await Promise.resolve()
  })
  await watch.run('fixture', 10, async (progress) => {
    progress(3)
    await new Promise<void>((resolve) => {
      stall = resolve
    })
  })
  assert.match(logs.join('\n'), /fixture: 3 B of 10 B, .*\/s/u)
  assert.match(logs.join('\n'), /fixture: no progress at 3 B of 10 B/u)
  assert.doesNotMatch(logs.join('\n'), /short/u)
})

void test('stalled subprocess exits 75, releases flock and resumes the measured partial', async (t) => {
  let stall = true
  const f = await fixture(t, ({ response, key }) => {
    if (!stall || key !== 'slow.bin') return false
    response.writeHead(200, { 'Content-Length': model.length })
    response.write(model.subarray(0, 3))
    return true
  })
  const first = file('first.bin', Buffer.from('first'))
  const slow = file('slow.bin')
  f.files.set(first.path, Buffer.from('first'))
  f.files.set(slow.path, model)
  await deploy(f.root, catalog({ first: entry([first]), slow: entry([slow]) }))
  const result = await cli(f, ['sync'], { LOCAL_MODELS_STALL_SECONDS: '1', LOCAL_MODELS_PROGRESS_SECONDS: '1' })
  assert.equal(result.code, 75, result.err)
  assert.match(result.err, /no progress at 3 B/u)
  assert.deepEqual(await readFile(`${blob(f, slow)}.incomplete`), model.subarray(0, 3))
  assert.equal((await report(f)).entries['first']?.status, 'ready')
  stall = false
  f.requests.length = 0
  assert.equal((await cli(f, ['sync'])).code, 0)
  assert.deepEqual(
    f.requests.map(({ key, offset }) => [key, offset]),
    [['slow.bin', 3]],
  )
})

void test('verification of a large cached file reports hash-phase progress', async (t) => {
  const f = await fixture(t)
  const size = 1024 ** 3
  const block = Buffer.alloc(8 * 1024 ** 2)
  const hash = createHash('sha256')
  for (let offset = 0; offset < size; offset += block.length) hash.update(block)
  const asset = { ...file(), size, sha256: hash.digest('hex') }
  const target = destination(asset, f.root)
  await write(target, '')
  await truncate(target, size)
  const logs: string[] = []
  const watch = new Watch({
    progressMs: 1,
    stallMs: 30_000,
    log: (message) => {
      logs.push(message)
    },
    onStall: () => {
      assert.fail('Verification stalled')
    },
  })
  assert(await reconcile(f, catalog({ base: entry([asset]) }), { watch }))
  assert.deepEqual(f.requests, [])
  assert.match(logs.join('\n'), /base: model.bin: verifying: .* of 1.0 GiB, .*\/s/u)
})

void test('requests survive an active sync, which serializes a concurrent second sync', async (t) => {
  let release: () => void = () => assert.fail('Request did not start')
  const f = await fixture(t, ({ response }) => {
    release = () => {
      response.writeHead(200, { 'Content-Length': model.length }).end(model)
    }
    return true
  })
  await deploy(f.root, catalog())
  const pending = join(f.root, '.state/pending')
  assert.equal((await cli(f, ['request'])).code, 0)
  assert(await exists(pending))
  const one = cli(f, ['sync'])
  await until(() => f.requests.length === 1)
  assert.equal(await exists(pending), false)
  assert.equal((await cli(f, ['request'])).code, 0)
  assert(await exists(pending))
  const two = cli(f, ['sync'])
  await delay(200)
  assert.equal(f.requests.length, 1)
  assert(await exists(pending))
  release()
  assert.equal((await one).code, 0)
  assert.equal((await two).code, 0)
  assert.equal(await exists(pending), false)
  assert.equal(f.requests.length, 1)
  assert.equal((await cli(f, ['request'])).code, 0)
  assert(await exists(pending))
})
