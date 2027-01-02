import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, chmod, open, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'

import { destination } from '../cache.ts'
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
  until,
  write,
} from './fixtures.ts'

void test('removed aliases are pruned and disabled entries re-enable offline', async (t) => {
  const f = await fixture(t)
  const disabled = file('disabled.bin', Buffer.from('disabled'), { repository: 'fixture/disabled' })
  f.files.set(disabled.path, Buffer.from('disabled'))
  await deploy(f.root, catalog({ base: entry([file()]), extra: entry([disabled]) }))
  assert.equal((await cli(f, ['sync'])).code, 0)
  const disabledView = await realpath(join(f.root, 'by-name/extra'))
  await deploy(f.root, catalog({ base: entry([file()]), extra: entry([disabled], { enabled: false }) }))
  assert.equal((await cli(f, ['sync'])).code, 0)
  assert.equal(await exists(join(f.root, 'by-name/extra')), false)
  assert((await exists(disabledView)) && (await exists(blob(f, disabled))))
  assert.equal((await report(f)).entries['extra'], undefined)
  await deploy(f.root, catalog({ base: entry([file()]), extra: entry([disabled]) }))
  f.requests.length = 0
  assert.equal((await cli(f, ['sync'], { HF_HUB_OFFLINE: '1' })).code, 0)
  assert.equal(await realpath(join(f.root, 'by-name/extra')), disabledView)
  assert.equal(f.requests.length, 0)
  await deploy(f.root, catalog())
  assert.equal((await cli(f, ['sync'])).code, 0)
  assert.equal(await exists(blob(f, disabled)), false)
  assert.equal(await exists(disabledView), false)
})

void test('sync and prune preserve a pinned Hub blob without a snapshot link', async (t) => {
  const f = await fixture(t)
  const stored = file('storage-only.gguf', Buffer.from('pinned storage-only weights'))
  const unpinned = file('obsolete.gguf', Buffer.from('obsolete weights'))
  await write(blob(f, stored), 'pinned storage-only weights')
  await write(blob(f, unpinned), 'obsolete weights')
  await deploy(f.root, catalog({ base: entry([file()]), stored: entry([stored], { unresolved: 'Storage only' }) }))

  const sync = await cli(f, ['sync'])
  assert.equal(sync.code, 0, sync.err)
  assert.equal(await exists(destination(stored, f.root)), false)
  assert.equal(await readFile(blob(f, stored), 'utf8'), 'pinned storage-only weights')
  assert.equal(await exists(blob(f, unpinned)), false)
  assert.equal((await cli(f, ['prune', '--apply'])).code, 0)
  assert.equal(await readFile(blob(f, stored), 'utf8'), 'pinned storage-only weights')

  await deploy(f.root, catalog())
  assert.equal((await cli(f, ['prune', '--apply'])).code, 0)
  assert.equal(await exists(blob(f, stored)), false)
})

void test('prune defers in-use files and retries after their holders close', async (t) => {
  const f = await fixture(t)
  assert(await reconcile(f))
  const handle = await open(blob(f))
  const remove = catalog({ keep: entry() })
  try {
    assert(await reconcile(f, remove))
    assert(await exists(blob(f)))
    assert(f.logs.some((log) => log.includes(`open by pid ${process.pid}`)))
  } finally {
    await handle.close()
  }
  assert(await reconcile(f, remove))
  assert.equal(await exists(blob(f)), false)
})

void test('prune also defers mapped files with no open descriptor', async (t) => {
  const f = await fixture(t)
  const executable = await findSleep()
  const content = await readFile(executable)
  const spec = file('sleep', content)
  f.files.set(spec.path, content)
  assert(await reconcile(f, catalog({ base: entry([spec]) })))
  const path = blob(f, spec)
  await chmod(path, 0o755)
  const child = spawn(path, ['30'], { stdio: 'ignore', env: {}, argv0: 'sleep' })
  const exited = new Promise<void>((resolve, reject) => {
    child.once('close', () => {
      resolve()
    })
    child.once('error', reject)
  })
  try {
    await until(async () => (await readFile(`/proc/${child.pid}/maps`, 'utf8')).includes(path))
    assert(await reconcile(f, catalog({ keep: entry() })))
    assert(await exists(path), f.logs.join('\n'))
    assert(f.logs.some((log) => log.includes(`open by pid ${child.pid}`)))
  } finally {
    child.kill()
    await exited
  }
  assert(await reconcile(f, catalog({ keep: entry() })))
  assert.equal(await exists(path), false)
})

async function findSleep(): Promise<string> {
  for (const directory of (process.env['PATH'] ?? '').split(delimiter)) {
    const executable = join(directory, 'sleep')
    try {
      await access(executable)
      return executable
    } catch {
      continue
    }
  }
  throw new Error('sleep fixture requires coreutils')
}

void test('invalid catalogs and mismatched generations cannot prune', async (t) => {
  const f = await fixture(t)
  await deploy(f.root, catalog())
  assert.equal((await cli(f, ['sync'])).code, 0)
  const retained = join(f.root, '.state/retained.json')
  const consumer = join(f.root, 'catalog.json')
  const unmodified = await readFile(consumer, 'utf8')
  for (const text of ['{', '{}', '{"entries":{}}', '{"entries":{"broken":{}}}']) {
    await write(consumer, text)
    assert.equal((await cli(f, ['prune', '--apply'])).code, 1)
    assert(await exists(blob(f)))
  }
  await write(consumer, unmodified)
  await write(retained, '{"generation":"broken","entries":null}')
  assert.equal((await cli(f, ['prune', '--apply'])).code, 1)
  await deploy(f.root, catalog({ keep: entry() }))
  await write(retained, '{"generation":"from-other-deployment","entries":{}}')
  const mismatch = await cli(f, ['sync'])
  assert.equal(mismatch.code, 0, mismatch.err)
  assert.match(mismatch.err, /another deployment/u)
  assert.equal((await cli(f, ['prune', '--apply'])).code, 1)
  assert(await exists(blob(f)))
  await rm(retained)
  assert.equal((await cli(f, ['prune', '--apply'])).code, 1)
  assert(await exists(blob(f)))
})

void test('dry run reports without writing, preserves unmanaged paths and removes obsolete standalone files', async (t) => {
  const f = await fixture(t)
  const direct = {
    url: 'https://fixture.invalid/dataset.bin',
    path: 'dataset.bin',
    target: 'dataset.bin',
    size: model.length,
    sha256: digest(model),
  }
  await write(destination(direct, f.root), model)
  await deploy(f.root, catalog({ base: entry([file()]), direct: entry([direct]) }))
  assert.equal((await cli(f, ['sync'])).code, 0)
  const outside = f.sibling('outside.bin')
  const unrelated = join(f.root, 'huggingface/models--unrelated--cache/snapshots', nextRevision, 'cache.bin')
  await write(outside, model)
  await write(unrelated, model)
  await symlink(outside, join(f.root, 'by-name/external'))
  await deploy(f.root, catalog({ keep: entry() }))
  const managed = join(f.root, '.state/managed.json')
  const before = await readFile(managed, 'utf8')
  const dryRun = await cli(f, ['prune', '--dry-run'])
  assert.equal(dryRun.code, 0, dryRun.err)
  assert.match(dryRun.out, /would remove/u)
  assert.match(dryRun.out, /standalone file no longer in catalog/u)
  assert.equal(await readFile(managed, 'utf8'), before)
  assert(await exists(destination(direct, f.root)))
  assert(await exists(blob(f)))
  assert.equal((await cli(f, ['prune', '--apply'])).code, 0)
  assert.equal(await exists(destination(direct, f.root)), false)
  assert.equal(await exists(blob(f)), false)
  assert.deepEqual(await readFile(outside), model)
  assert.deepEqual(await readFile(unrelated), model)
})

void test('a disabled-only catalog cannot prune', async (t) => {
  const f = await fixture(t)
  assert(await reconcile(f))
  assert.equal(await reconcile(f, catalog({ base: entry([file()], { enabled: false }) })), false)
  assert(await exists(blob(f)))
  assert.match(f.logs.join('\n'), /no enabled entries/u)
})

void test('validate and status preserve CLI exit states and detect stale readiness', async (t) => {
  const f = await fixture(t)
  await deploy(f.root, catalog())
  assert.equal((await cli(f, ['validate'])).code, 0)
  assert.equal((await cli(f, ['status'])).code, 1)
  assert.equal((await cli(f, ['sync'])).code, 0)
  const status = await cli(f, ['status'])
  assert.equal(status.code, 0)
  assert.match(status.out, /base\s+ready/u)
  await deploy(f.root, catalog({ base: entry([file()]), other: entry([], { unresolved: 'Pending source' }) }))
  const stale = await cli(f, ['status'])
  assert.equal(stale.code, 1)
  assert.match(stale.out, /previous deployment/u)
  assert.match(stale.out, /other\s+pending/u)
})
