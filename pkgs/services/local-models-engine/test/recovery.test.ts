import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, open, readFile, readlink, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { Cache, destination } from '../cache.ts'
import type { RemoteFile } from '../catalog.ts'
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
  write,
} from './fixtures.ts'

async function runFlock(args: readonly string[], fd?: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', args, {
      stdio: fd === undefined ? 'ignore' : ['ignore', 'ignore', 'ignore', fd],
    })
    child.once('error', reject)
    child.once('exit', resolve)
  })
}

async function heldLock(path: string): Promise<Awaited<ReturnType<typeof open>>> {
  await write(path, '')
  const handle = await open(path, 'r+')
  try {
    assert.equal(await runFlock(['-x', '3'], handle.fd), 0)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

void test('a competing Hub writer can finish the partial before sync repairs the snapshot', async (t) => {
  const f = await fixture(t)
  const asset = file()
  const target = destination(asset, f.root)
  const path = join(f.root, 'huggingface/.locks/models--fixture--model', `${digest(model)}.lock`)
  await deploy(f.root, catalog())
  const hold = await heldLock(path)
  const partial = `${blob(f)}.incomplete`
  try {
    const inode = (await hold.stat()).ino
    await write(partial, model.subarray(0, 3))
    const waiting = Promise.withResolvers<undefined>()
    const run = cli(
      f,
      ['sync'],
      {},
      {
        onStderr: (stderr) => {
          if (stderr.includes('waiting for Hub blob lock')) waiting.resolve(undefined)
        },
      },
    )
    await Promise.race([
      waiting.promise,
      run.then((result) => assert.fail(`Sync exited while competing writer owned the lock: ${result.err}`)),
    ])
    assert.deepEqual(f.requests, [])
    assert.deepEqual(await readFile(partial), model.subarray(0, 3))
    assert.equal(await exists(target), false)

    await write(partial, model)
    await rename(partial, blob(f))
    await hold.close()
    const result = await run
    assert.equal(result.code, 0, result.err)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(await readFile(target), model)
    assert.equal((await stat(path)).ino, inode)
  } finally {
    await hold.close()
  }
})

void test('Hub lock remains held through verification and snapshot publication', async (t) => {
  const f = await fixture(t)
  const lock = join(f.root, 'huggingface/.locks/models--fixture--model', `${digest(model)}.lock`)
  const target = destination(file(), f.root)
  const published = Cache.prototype.signature
  let seen = false
  t.mock.method(Cache.prototype, 'signature', async function (this: Cache, path: string, spec: RemoteFile) {
    const result = await published.call(this, path, spec)
    if (path === target && result !== undefined) {
      assert.equal(await runFlock(['-n', lock, 'true']), 1)
      assert.deepEqual(await readFile(target), model)
      seen = true
    }
    return result
  })
  assert(await reconcile(f))
  assert(seen)
  const info = await stat(lock)
  assert.equal(info.mode & 0o777, 0o664)
  assert.equal(await runFlock(['-n', lock, 'true']), 0)
  assert.equal((await stat(lock)).ino, info.ino)
})

void test('a waiter reopens the Hub lock when a peer replaces the lock inode', async (t) => {
  const f = await fixture(t)
  const path = join(f.root, 'huggingface/.locks/models--fixture--model', `${digest(model)}.lock`)
  await deploy(f.root, catalog())
  const old = await heldLock(path)
  try {
    const waiting = Promise.withResolvers<undefined>()
    const waitingAgain = Promise.withResolvers<undefined>()
    const run = cli(
      f,
      ['sync'],
      {},
      {
        onStderr: (stderr) => {
          const messages = stderr.match(/waiting for Hub blob lock/gu)?.length ?? 0
          if (messages > 0) waiting.resolve(undefined)
          if (messages > 1) waitingAgain.resolve(undefined)
        },
      },
    )
    const prematureExit = run.then((result) =>
      assert.fail(`Sync exited while a writer was active: ${result.err}`),
    )
    await Promise.race([waiting.promise, prematureExit])

    await rm(path)
    const replacement = await heldLock(path)
    try {
      const inode = (await replacement.stat()).ino
      await old.close()
      await Promise.race([waitingAgain.promise, prematureExit])
      assert.deepEqual(f.requests, [])
      assert.equal(await exists(destination(file(), f.root)), false)
      await write(blob(f), model)
      await replacement.close()
      assert.equal((await run).code, 0)
      assert.deepEqual(f.requests, [])
      assert.equal((await stat(path)).ino, inode)
    } finally {
      await replacement.close()
    }
  } finally {
    await old.close()
  }
})

void test('an idle Hub peer causes exit 75 and restart resumes after the lock is released', async (t) => {
  const f = await fixture(t)
  const bytes = Buffer.from('held-model')
  const asset = file('held.bin', bytes)
  const repo = 'huggingface/.locks/models--fixture--model'
  const lockPath = join(f.root, repo, `${digest(bytes)}.lock`)
  const partial = `${blob(f, asset)}.incomplete`
  const target = destination(asset, f.root)
  f.files.set(asset.path, bytes)
  await deploy(f.root, catalog({ first: entry([file()]), held: entry([asset]) }))
  assert.equal((await cli(f, ['sync'])).code, 0)
  const before = await report(f)
  const previousLink = await readlink(target)
  await rm(blob(f, asset))
  await write(partial, bytes.subarray(0, 3))
  f.requests.length = 0

  await mkdir(dirname(lockPath), { recursive: true })
  const holder = spawn(
    'flock',
    [
      '--no-fork',
      '--exclusive',
      lockPath,
      process.execPath,
      '-e',
      'process.stdout.write("locked\\n"); process.stdin.resume()',
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const released = once(holder, 'close')
  try {
    await once(holder.stdout, 'data')
    const waiting = Promise.withResolvers<undefined>()
    const stalled = cli(
      f,
      ['sync'],
      { LOCAL_MODELS_STALL_SECONDS: '1' },
      {
        signal: AbortSignal.timeout(5000),
        onStderr: (output) => {
          if (output.includes('waiting for Hub blob lock')) waiting.resolve(undefined)
        },
      },
    )
    await Promise.race([
      waiting.promise,
      stalled.then((result) => assert.fail(`Sync exited before contention: ${result.err}`)),
    ])
    assert.equal((await cli(f, ['request'])).code, 0)
    // The CLI closes stderr while the peer still owns the lock, so no flock waiter remains.
    const interrupted = await stalled
    assert.equal(interrupted.code, 75, interrupted.err)
    assert.match(interrupted.err, /waiting for Hub blob lock: no progress at 3 B/u)
    assert.equal(holder.exitCode, null)
    assert.equal(await runFlock(['-n', lockPath, 'true']), 1)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(await readFile(partial), bytes.subarray(0, 3))
    assert.equal(await readlink(target), previousLink)
    await assert.rejects(stat(target), { code: 'ENOENT' })
    assert(await exists(join(f.root, '.state/pending')))

    const readiness = await report(f)
    assert.equal(readiness.catalogFingerprint, before.catalogFingerprint)
    assert.equal(readiness.complete, false)
    assert.equal(readiness.entries['first']?.status, 'ready')
    assert.equal(readiness.entries['held'], undefined)
    assert.equal((await cli(f, ['status'])).code, 1)
  } finally {
    holder.stdin.end()
    await released
  }

  const result = await cli(f, ['sync'])
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(
    f.requests.map(({ key, offset }) => [key, offset]),
    [[asset.path, 3]],
  )
  assert.deepEqual(await readFile(destination(asset, f.root)), bytes)
  assert.equal(await exists(partial), false)
  assert.equal(await exists(join(f.root, '.state/pending')), false)
  assert.equal((await cli(f, ['status'])).code, 0)
})

void test('failed repair is checkpointed before a later stalled transfer exits 75', async (t) => {
  const lost = file('lost.bin')
  const slowBytes = Buffer.from('other-body')
  const slow = file('slow.bin', slowBytes)
  let broken = false
  const rejectRepair = Promise.withResolvers<() => void>()
  const f = await fixture(t, ({ key, response }) => {
    if (!broken) return false
    if (key === lost.path)
      rejectRepair.resolve(() => {
        response.writeHead(404).end()
      })
    else {
      response.writeHead(200, { 'Content-Length': slow.size })
      response.write(slowBytes.subarray(0, 3))
    }
    return true
  })
  f.files.set(lost.path, model)
  f.files.set(slow.path, slowBytes)
  await deploy(f.root, catalog({ lost: entry([lost]), slow: entry([slow]) }))
  assert.equal((await cli(f, ['sync'])).code, 0)
  const previous = await report(f)
  assert(previous.complete)
  await write(blob(f, lost), Buffer.alloc(model.length, 42))
  await rm(blob(f, slow))
  broken = true

  const run = cli(f, ['sync'], { LOCAL_MODELS_STALL_SECONDS: '2' })
  const fail = await Promise.race([
    rejectRepair.promise,
    run.then((result) => assert.fail(`Sync exited before the failed repair request: ${result.err}`)),
  ])
  try {
    const pending = await report(f)
    assert.equal(pending.complete, false)
    assert.equal(pending.entries['lost'], undefined)
  } finally {
    fail()
  }
  const result = await run
  assert.equal(result.code, 75, result.err)
  assert.match(result.err, /HTTP 404 Not Found for fixture\/model\/lost\.bin/u)
  await assert.rejects(stat(destination(lost, f.root)), { code: 'ENOENT' })
  const readiness = await report(f)
  assert.equal(readiness.complete, false)
  assert.equal(readiness.catalogFingerprint, previous.catalogFingerprint)
  assert.equal(readiness.entries['lost']?.status, 'missing')
  assert.equal(readiness.entries['slow'], undefined)
  const status = await cli(f, ['status'])
  assert.equal(status.code, 1, status.err)
  assert.match(status.out, /lost\s+missing/u)
  assert.match(status.out, /slow\s+pending/u)
  assert.deepEqual(await readFile(`${blob(f, slow)}.incomplete`), slowBytes.subarray(0, 3))

  broken = false
  f.requests.length = 0
  assert.equal((await cli(f, ['sync'])).code, 0)
  assert.deepEqual(
    f.requests.map(({ key, offset }) => [key, offset]),
    [
      [lost.path, 0],
      [slow.path, 3],
    ],
  )
  assert.equal((await cli(f, ['status'])).code, 0)
})
