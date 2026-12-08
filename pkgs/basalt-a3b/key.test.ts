import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { keyPath, serviceKey } from './key.ts'

test('service key is private, random, reusable, and read through the runtime file', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'a3b-key-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  const key = await serviceKey(runtime, true)
  assert.match(key, /^[a-f0-9]{64}$/u)
  assert.equal(await serviceKey(runtime, true), key)
  assert.equal((await readFile(keyPath(runtime), 'utf8')).trim(), key)
  assert.equal((await stat(keyPath(runtime))).mode & 0o777, 0o600)
  assert.equal((await stat(dirname(keyPath(runtime)))).mode & 0o777, 0o700)
  const other = await mkdtemp(join(tmpdir(), 'a3b-key-other-'))
  t.after(() => rm(other, { recursive: true, force: true }))
  assert.notEqual(await serviceKey(other, true), key)
})

test('key reads refuse public modes and symlinks', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'a3b-key-policy-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  await serviceKey(runtime, true)
  await chmod(keyPath(runtime), 0o644)
  await assert.rejects(serviceKey(runtime), /0600/u)
  await rm(keyPath(runtime))
  await symlink('/dev/null', keyPath(runtime))
  await assert.rejects(serviceKey(runtime), { code: 'ELOOP' })
  assert.throws(() => keyPath(undefined), /XDG_RUNTIME_DIR/u)
  assert.throws(() => keyPath('relative'), /absolute/u)
})
