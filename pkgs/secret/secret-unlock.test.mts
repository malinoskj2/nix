import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { once } from 'node:events'
import { constants, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const nodeHelper = process.argv[2]
assert.ok(nodeHelper !== undefined && nodeHelper.length > 0, 'missing packaged helper path')
const helperPath: string = nodeHelper
const libcrypt = process.env['SECRET_UNLOCK_TEST_LIBCRYPT'] ?? 'libcrypt.so.2'

const credentials = `
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
const args = process.argv.slice(2)
const { FIXTURE_PREFIX, FIXTURE_MODE, FIXTURE_DIR } = process.env
const prefix = Buffer.from(FIXTURE_PREFIX, 'hex')
const input = readFileSync(0)
if (FIXTURE_MODE === 'fail') process.exit(1)
if (FIXTURE_MODE === 'hold' && args[0] === 'encrypt') {
  writeFileSync(FIXTURE_DIR + '/waiting', '')
  const deadline = Date.now() + 40_000
  while (!existsSync(FIXTURE_DIR + '/release')) {
    if (Date.now() >= deadline) process.exit(1)
    await setTimeout(20)
  }
}
if (args[0] === 'encrypt') {
  assert.deepEqual(args, ['encrypt', '--with-key=host+tpm2', '--name=secrets-age-key', '-', '-'])
  process.stdout.write(Buffer.concat([prefix, input]))
} else {
  assert.deepEqual(args, ['decrypt', '--name=secrets-age-key', '-', '-'])
  if (!input.subarray(0, prefix.length).equals(prefix)) process.exit(1)
  const inner = input.subarray(prefix.length)
  if (FIXTURE_MODE === 'tamper') inner[inner.length - 1] ^= 1
  process.stdout.write(inner)
}
`

function run(tool: string, args: readonly string[], options = {}) {
  const result = spawnSync(tool, args, { ...options, timeout: 40_000, encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

function secretLine() {
  return randomBytes(24).toString('hex')
}

const user = `fixture-${randomBytes(6).toString('hex')}`
const old = secretLine()
const next = secretLine()
const wrong = secretLine()

function shadow(pass: string) {
  const result = run('openssl', ['passwd', '-6', '-stdin'], { input: `${pass}\n` })
  assert.equal(result.status, 0)
  return `${user}:${result.stdout.trim()}:0:0:99999:7:::\n`
}

const oldShadow = shadow(old)
const nextShadow = shadow(next)
const invalidShadow = shadow(wrong)
const key = randomBytes(79)
const machinePrefix = randomBytes(32).toString('hex')

async function fixture(root: string, name: string) {
  const directory = join(root, name)
  const live = join(directory, 'live', 'key')
  const staged = join(directory, 'live', 'staged')
  const lock = join(directory, 'live', '.lock')
  const sealed = join(directory, 'store', 'sealed')
  const pending = join(directory, 'store', 'rewrap-pending')
  const legacy = join(directory, 'plain')
  const profile = join(directory, 'shadow')
  const config = join(directory, 'config.json')
  const creds = join(directory, 'credentials')
  const runner = join(directory, 'timer')
  const service = join(directory, 'service')

  await fs.mkdir(join(directory, 'live'), { recursive: true, mode: 0o700 })
  await fs.writeFile(legacy, key, { mode: 0o600 })
  await fs.writeFile(profile, oldShadow, { mode: 0o600 })
  await fs.writeFile(creds, `#!${process.execPath}\n${credentials}`, { mode: 0o700 })
  await fs.writeFile(runner, `#!${process.execPath}
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
const [quiet, collect, ttl, unit, helper, command, ident] = process.argv.slice(2)
assert.deepEqual([quiet, collect, ttl, helper, command], ['--quiet', '--collect', '--on-active=60', 'fixture-helper', 'discard'])
assert.match(ident, /^\\d+-\\d+$/)
assert.match(unit, new RegExp('^--unit=secrets-unstage-' + ident + '-\\\\d+$'))
if (process.env.FIXTURE_MODE === 'fail-timer') process.exit(1)
if (process.env.FIXTURE_MODE === 'stall-timer') await new Promise(done => setTimeout(done, 60_000))
writeFileSync(process.env.FIXTURE_DIR + '/timer-registered', ident)
`, { mode: 0o700 })
  await fs.writeFile(service, `#!${process.execPath}
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
assert.deepEqual(process.argv.slice(2), ['start', '--no-block', 'secrets-apply.service'])
writeFileSync(process.env.FIXTURE_DIR + '/deploy-called', '')
`, { mode: 0o700 })
  await fs.writeFile(config, JSON.stringify({
    keyFile: live,
    unlock: { user, sealedKeyFile: sealed, systemdCreds: creds, systemdRun: runner, systemctl: service, helper: 'fixture-helper', libcrypt },
  }))

  function fixtureEnvironment(extra: NodeJS.ProcessEnv) {
    return {
      SECRETS_CONFIG: config,
      SECRET_UNLOCK_FIXTURE_SHADOW: profile,
      FIXTURE_PREFIX: machinePrefix,
      FIXTURE_DIR: directory,
      PATH: process.env['PATH'],
      ...extra,
    }
  }

  function command(args: readonly string[], input = '', extra: NodeJS.ProcessEnv = {}) {
    return run(helperPath, args, { input, env: fixtureEnvironment(extra) })
  }

  function pam(phase: string, input = '', extra: NodeJS.ProcessEnv = {}) {
    return command(['pam'], input, { PAM_USER: user, PAM_TYPE: phase, ...extra })
  }

  function start(args: readonly string[], input: string, extra: NodeJS.ProcessEnv) {
    const child = spawn(helperPath, args, { stdio: ['pipe', 'ignore', 'pipe'], env: fixtureEnvironment(extra) })
    child.stdin.end(input)
    child.stderr.setEncoding('utf8')
    let stderr = ''
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    const finished = new Promise<{ code: number | null, stderr: string }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => { resolve({ code, stderr }) })
    })
    return { child, finished }
  }

  return { directory, live, staged, lock, sealed, pending, legacy, profile, command, pam, start }
}

async function withinFixture(fn: (directory: string) => Promise<void>) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'secret-unlock-'))
  try {
    await fn(directory)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

async function missing(path: string) {
  await assert.rejects(fs.stat(path), { code: 'ENOENT' })
}

async function untilFile(path: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      await fs.access(path)
      return
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    }
    await delay(20)
  }
  assert.fail('fixture subprocess did not reach its barrier')
}

async function pollFor<T>(probe: () => Promise<T | undefined>, message: string): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await probe()
    if (value !== undefined) return value
    await delay(20)
  }
  assert.fail(message)
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

async function procFile(path: string) {
  try {
    return await fs.readFile(path, 'utf8')
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ESRCH')) throw error
    return undefined
  }
}

async function processState(pid: number) {
  const stat = await procFile(`/proc/${pid}/stat`)
  if (stat === undefined) return undefined
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/u)
  const start = fields[19]
  assert.ok(start !== undefined, 'missing process start time')
  return { pid, start, state: fields[0] }
}

async function supervisedProcess(launcher: number) {
  const children = await procFile(`/proc/${launcher}/task/${launcher}/children`)
  const first = children?.trim().split(/\s+/u)[0]
  if (first === undefined || !/^\d+$/u.test(first)) return undefined
  return processState(Number(first))
}

async function fifoWriter(path: string) {
  try {
    return await fs.open(path, constants.O_WRONLY | constants.O_NONBLOCK)
  } catch (error) {
    if (!hasCode(error, 'ENXIO')) throw error
    return undefined
  }
}

function killFixtureWorker(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if (!hasCode(error, 'ESRCH')) throw error
  }
}

function assertKey(actual: Buffer) {
  assert.ok(actual.equals(key), 'generated identity bytes differ')
}

function success(result: ReturnType<typeof run>) {
  assert.equal(result.status, 0, result.stderr)
}

function refusal(result: ReturnType<typeof run>, message: RegExp) {
  assert.equal(result.status, 1)
  assert.match(result.stderr, message)
}

const matching = (pass: string) => `${pass}\n${pass}\n`
const invalidWrap = /wrong password, or the key was sealed on another machine/

function skw1Key(password: Buffer | string, salt: Buffer) {
  return scryptSync(password, salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 })
}

function openExpectedWrap(sealed: Buffer, password: string, expectedLength: number) {
  const fixturePrefix = Buffer.from(machinePrefix, 'hex')
  assert.ok(sealed.subarray(0, fixturePrefix.length).equals(fixturePrefix))
  const inner = sealed.subarray(fixturePrefix.length)
  assert.equal(inner.length, 4 + 16 + 12 + expectedLength + 16)
  assert.equal(inner.toString('ascii', 0, 4), 'SKW1')

  const tagOffset = 32 + expectedLength
  const derived = skw1Key(password, inner.subarray(4, 20))
  try {
    const decipher = createDecipheriv('chacha20-poly1305', derived, inner.subarray(20, 32), { authTagLength: 16 })
    decipher.setAAD(Buffer.from('SKW1'), { plaintextLength: expectedLength })
    decipher.setAuthTag(inner.subarray(tagOffset))
    return Buffer.concat([decipher.update(inner.subarray(32, tagOffset)), decipher.final()])
  } finally {
    derived.fill(0)
  }
}

function referenceWrap(plain: Buffer, password: string) {
  const salt = randomBytes(16)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('chacha20-poly1305', skw1Key(password, salt), nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from('SKW1'), { plaintextLength: plain.length })
  return Buffer.concat([Buffer.from('SKW1'), salt, nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}

void test('the packaged helper opens and writes SKW1 blobs matching an independent reference', async () => {
  await withinFixture(async (root) => {
    const prefix = Buffer.from(machinePrefix, 'hex')
    for (const [name, length] of [['binary', 79], ['empty', 0]] as const) {
      const f = await fixture(root, name)
      const password = secretLine()
      const identity = randomBytes(length)
      const blob = referenceWrap(identity, password)
      await fs.mkdir(join(f.directory, 'store'), { mode: 0o700 })
      await fs.writeFile(f.sealed, Buffer.concat([prefix, blob]), { mode: 0o600 })

      const output = join(f.directory, 'restored')
      success(f.command(['unwrap-to', output], `${password}\n`))
      assert.ok((await fs.readFile(output)).equals(identity), 'the reference wrap did not round-trip')

      const refused = join(f.directory, 'refused')
      refusal(f.command(['unwrap-to', refused], `${secretLine()}\n`), invalidWrap)
      const tampered = Buffer.from(blob)
      tampered[tampered.length - 1] ^= 1
      await fs.writeFile(f.sealed, Buffer.concat([prefix, tampered]), { mode: 0o600 })
      refusal(f.command(['unwrap-to', refused], `${password}\n`), invalidWrap)
      await missing(refused)
    }
  })
})

void test('the fresh wrap has the expected SKW1 format and rejects altered or foreign wraps', async () => {
  await withinFixture(async (root) => {
    const f = await fixture(root, 'wrap')
    refusal(f.command(['migrate', f.legacy], `${old}\n${wrong}\n`), /passwords differ/)
    refusal(f.command(['migrate', f.legacy], matching(wrong)), /current login password/)
    await missing(f.sealed)
    await missing(f.live)

    success(f.command(['migrate', f.legacy], matching(old)))
    const sealed = await fs.readFile(f.sealed)
    assertKey(openExpectedWrap(sealed, old, key.length))
    assertKey(await fs.readFile(f.live))
    assertKey(await fs.readFile(f.legacy))
    assert.equal((await fs.stat(f.sealed)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(f.live)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(join(f.directory, 'store'))).mode & 0o777, 0o700)
    success(f.command(['lock']))
    const output = join(f.directory, 'recovery', 'copy')
    refusal(f.command(['unwrap-to', output], `${wrong}\n`), invalidWrap)
    refusal(f.command(['unwrap-to', output], `${old}\n`, { FIXTURE_MODE: 'tamper' }), invalidWrap)
    refusal(f.command(['unwrap-to', output], `${old}\n`, { FIXTURE_PREFIX: randomBytes(32).toString('hex') }), invalidWrap)
    await missing(output)
    success(f.command(['unwrap-to', output], `${old}\n`))
    assertKey(await fs.readFile(output))
    success(f.command(['unlock'], `${old}\n`))
    assertKey(await fs.readFile(f.live))
    refusal(f.command(['init']), /exists; use rewrap/)
    refusal(f.command(['unwrap-to']), /usage: secret-unlock/)

    const otherKey = join(f.directory, 'other')
    await fs.writeFile(otherKey, randomBytes(79))
    refusal(f.command(['migrate', otherKey], `${old}\n`), /holds a different key/)
    await fs.writeFile(f.live, randomBytes(79))
    refusal(f.command(['migrate', f.legacy], `${old}\n`), /a different host key is unlocked/)
    success(f.command(['lock']))
    success(f.command(['migrate', f.legacy], `${old}\n`))
    assertKey(await fs.readFile(f.live))

    const before = (await fs.stat(f.sealed)).ino
    const failed = f.command(['wrap-into', f.legacy, f.sealed], matching(old), { FIXTURE_MODE: 'tamper' })
    assert.equal(failed.status, 1)
    assert.equal((await fs.stat(f.sealed)).ino, before)
    await missing(`${f.sealed}.new`)
  })
})

void test('PAM stages only after discard registration, commits by parent identity, and respects flock', async () => {
  await withinFixture(async (root) => {
    const f = await fixture(root, 'pam')
    await fs.copyFile(f.legacy, f.live)
    success(f.command(['init'], matching(old)))
    success(f.command(['lock']))
    success(f.pam('auth', old, { PAM_USER: 'other-user' }))
    success(f.pam('auth', wrong))
    await missing(f.staged)
    assert.match(f.pam('auth', old, { FIXTURE_MODE: 'fail-timer' }).stderr, /schedule the staged/)
    await missing(f.staged)
    const stalled = f.pam('auth', old, { FIXTURE_MODE: 'stall-timer' })
    success(stalled)
    assert.match(stalled.stderr, /schedule the staged/)
    await missing(f.staged)

    success(f.pam('auth', old))
    await missing(f.live)
    await missing(join(f.directory, 'deploy-called'))
    const [ident] = await fs.readdir(f.staged)
    assert.ok(ident !== undefined)
    assert.equal((await fs.readFile(join(f.directory, 'timer-registered'), 'utf8')), ident)
    assert.equal((await fs.stat(f.staged)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(join(f.staged, ident))).mode & 0o777, 0o600)
    assertKey(await fs.readFile(join(f.staged, ident)))
    success(f.pam('auth', wrong))
    assert.deepEqual(await fs.readdir(f.staged), [])

    success(f.pam('auth', old))
    await fs.writeFile(join(f.staged, `${ident}.leftover.tmp`), '')
    success(f.command(['discard', `/ignored/${ident}`]))
    assert.deepEqual(await fs.readdir(f.staged), [])
    success(f.pam('auth', old))
    const expired = new Date(Date.now() - 65_000)
    await fs.utimes(join(f.staged, ident), expired, expired)
    success(f.pam('open_session'))
    await missing(f.live)

    const hold = spawn('flock', [f.lock, 'sh', '-c', 'printf ready; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const exited = once(hold, 'close')
    try {
      await once(hold.stdout, 'data')
      const busy = f.pam('auth', old)
      success(busy)
      assert.match(busy.stderr, /another secret command held the key/)
      assert.deepEqual(await fs.readdir(f.staged), [])
      const changed = f.pam('password', old)
      success(changed)
      assert.match(changed.stderr, /another secret command held the key/)
      assert.equal((await fs.stat(f.pending)).size, 0)
    } finally {
      hold.stdin.end()
      await exited
    }
    success(f.pam('auth', old))
    success(f.pam('open_session'))
    assertKey(await fs.readFile(f.live))
    await fs.access(join(f.directory, 'deploy-called'))
    assert.deepEqual(await fs.readdir(f.staged), [])
    success(f.pam('password', old))
    await missing(f.pending)
  })
})

void test('PAM password changes preserve the old wrap on failure and restore pending across a racing change', async () => {
  await withinFixture(async (root) => {
    const f = await fixture(root, 'pam')
    success(f.command(['migrate', f.legacy], matching(old)))
    await fs.writeFile(f.profile, nextShadow)

    const original = (await fs.stat(f.sealed)).ino
    const unconfirmed = f.pam('password', old)
    success(unconfirmed)
    assert.match(unconfirmed.stderr, /not confirmed in the shadow file/)
    await missing(f.pending)
    const failed = f.pam('password', next, { FIXTURE_MODE: 'fail' })
    success(failed)
    assert.match(failed.stderr, /rewrapping failed \(CalledProcessError\)/)
    assert.equal((await fs.stat(f.sealed)).ino, original)
    await fs.access(f.pending)

    success(f.command(['lock']))
    const locked = f.pam('password', next)
    success(locked)
    assert.match(locked.stderr, /while the secrets were locked/)
    refusal(f.command(['unlock'], `${next}\n`), invalidWrap)
    success(f.command(['rewrap'], `${old}\n${matching(next)}`))
    await missing(f.pending)
    await fs.writeFile(f.profile, oldShadow)

    const held = f.start(['pam'], old, { PAM_USER: user, PAM_TYPE: 'password', FIXTURE_MODE: 'hold' })
    try {
      await untilFile(join(f.directory, 'waiting'))
      await fs.writeFile(f.profile, invalidShadow)
      success(f.pam('password', wrong))
      await fs.access(f.pending)
      await fs.writeFile(join(f.directory, 'release'), '')
      const settled = await held.finished
      assert.equal(settled.code, 0)
      assert.match(settled.stderr, /password changed again while rewrapping/)
      await fs.access(f.pending)
    } finally {
      held.child.kill('SIGKILL')
      await held.finished
    }
    success(f.command(['lock']))
    success(f.command(['rewrap'], `${old}\n${matching(wrong)}`))
    await missing(f.pending)
    assertKey(await fs.readFile(f.live))
  })
})

void test('a blocked shadow recheck times out and restores the pending flag', async () => {
  await withinFixture(async (root) => {
    const f = await fixture(root, 'timeout')
    success(f.command(['migrate', f.legacy], matching(old)))
    await fs.writeFile(f.profile, nextShadow)
    const held = f.start(['pam'], next, { PAM_USER: user, PAM_TYPE: 'password', FIXTURE_MODE: 'hold' })
    try {
      await untilFile(join(f.directory, 'waiting'))
      await fs.writeFile(f.pending, '')
      await fs.unlink(f.profile)
      success(run('mkfifo', [f.profile]))
      await fs.writeFile(join(f.directory, 'release'), '')
      const result = await held.finished
      assert.equal(result.code, 0)
      assert.match(result.stderr, /secret-unlock failed: TimeoutError/)
      assert.equal((await fs.stat(f.pending)).mode & 0o777, 0o600)
    } finally {
      held.child.kill('SIGKILL')
      await held.finished
    }
  })
})

void test('invalid config cannot echo its contents and blocked config cannot hold PAM open', async () => {
  await withinFixture(async (root) => {
    const f = await fixture(root, 'blocked')
    const malformed = join(f.directory, 'malformed')
    const marker = secretLine()
    await fs.writeFile(malformed, `invalid-${marker}`, { mode: 0o600 })
    const failed = f.command(['lock'], '', { SECRETS_CONFIG: malformed })
    assert.equal(failed.status, 1)
    assert.ok(!failed.stderr.includes(marker), 'the CLI echoed the generated config marker')
    assert.equal(failed.stderr, 'secret-unlock: JSONDecodeError: invalid unlock configuration JSON\n')

    const fifo = join(f.directory, 'blocked-config')
    success(run('mkfifo', ['-m', '600', fifo]))
    const start = performance.now()
    const blocked = f.pam('auth', '', { SECRETS_CONFIG: fifo })
    const elapsed = performance.now() - start
    success(blocked)
    assert.equal(blocked.stderr, 'secret-unlock failed: TimeoutError\n')
    assert.ok(elapsed >= 29_000 && elapsed < 33_000, `unexpected PAM deadline: ${elapsed} ms`)
    await missing(f.lock)
    await missing(f.live)
    await missing(f.staged)
  })
})

void test('failed rename removes the plaintext temporary file and successful publication preserves modes', async () => {
  await withinFixture(async (root) => {
    const f = await fixture(root, 'publication')
    success(f.command(['migrate', f.legacy], matching(old)))
    const parent = join(f.directory, 'restore')
    const target = join(parent, 'key')
    await fs.mkdir(target, { recursive: true, mode: 0o700 })
    const failed = f.command(['unwrap-to', target], `${old}\n`)
    assert.equal(failed.status, 1)
    assert.deepEqual(await fs.readdir(parent), ['key'])
    assert.ok((await fs.stat(target)).isDirectory())
    await fs.rmdir(target)
    const restored = f.command(['unwrap-to', target], `${old}\n`)
    success(restored)
    assert.equal(restored.stdout, '')
    assert.equal(restored.stderr, '')
    assert.deepEqual(await fs.readdir(parent), ['key'])
    assertKey(await fs.readFile(target))
    assert.equal((await fs.stat(target)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(parent)).mode & 0o777, 0o700)
  })
})

void test('terminating just the PAM launcher stops its child during blocked config I/O', async () => {
  await withinFixture(async (root) => {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      const f = await fixture(root, signal)
      const fifo = join(f.directory, 'blocked-config')
      success(run('mkfifo', ['-m', '600', fifo]))
      const { child, finished } = f.start(['pam'], '', {
        SECRETS_CONFIG: fifo, PAM_USER: user, PAM_TYPE: 'auth',
      })
      const launcher = child.pid
      assert.ok(launcher !== undefined)
      let worker: Awaited<ReturnType<typeof processState>>
      let writer: Awaited<ReturnType<typeof fifoWriter>>

      async function workerAlive(): Promise<boolean> {
        if (worker === undefined) return false
        const current = await processState(worker.pid)
        return current?.start === worker.start && current.state !== 'Z' && current.state !== 'X'
      }

      try {
        worker = await pollFor(async () => supervisedProcess(launcher), 'PAM child did not start')
        writer = await pollFor(async () => fifoWriter(fifo), 'PAM child did not open the config FIFO')
        assert.ok(await workerAlive(), 'PAM child exited before launcher cancellation')
        assert.ok(child.kill(signal))
        await pollFor(async () => await workerAlive() ? undefined : true, 'blocked PAM child survived launcher cancellation')
        const { code, stderr } = await Promise.race([
          finished,
          delay(3_000, undefined, { ref: false }).then(() => assert.fail('PAM launcher did not close')),
        ])
        assert.equal(code, signal === 'SIGTERM' ? 143 : null)
        assert.equal(stderr, '')
        await missing(f.lock)
        await missing(f.live)
      } finally {
        if (worker !== undefined && await workerAlive()) killFixtureWorker(worker.pid)
        child.kill('SIGKILL')
        await writer?.close()
        await Promise.race([finished, delay(3_000, undefined, { ref: false }).then(() => assert.fail('PAM fixture cleanup timed out'))])
      }
    }
  })
})
