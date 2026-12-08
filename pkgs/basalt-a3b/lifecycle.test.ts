import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ALIASES, proxyConfig, stopReason } from './profile.ts'
import { supervise } from '../gpu-scheduler/supervise.ts'
import { serviceKey } from './key.ts'

const execute = promisify(execFile)

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port')
  return address.port
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let attempts = 0; attempts < 150; attempts++) {
    if (await check()) return
    await delay(100)
  }
  throw new Error('Timed out waiting for lifecycle transition')
}

test('real proxy starts lazy, swaps modes, unloads on idle, reloads, and rejects a port conflict', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'a3b-lifecycle-'))
  const port = await freePort()
  const log = join(directory, 'engines.log')
  const key = await serviceKey(directory, true)
  await writeFile(log, '')
  const config = join(directory, 'proxy.json')
  const command = [process.execPath, fileURLToPath(new URL('./fake-engine.fixture.ts', import.meta.url)), log]
  await writeFile(config, JSON.stringify(proxyConfig(command, key, 1)))
  const proxy = spawn('llama-swap', ['-config', config, '-listen', `127.0.0.1:${String(port)}`], { stdio: 'ignore' })
  const done = once(proxy, 'exit')
  t.after(async () => { proxy.kill('SIGTERM'); await done; await rm(directory, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${String(port)}`
  await until(async () => {
    try {
      return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })).ok
    } catch (error) {
      if (error instanceof TypeError || error instanceof DOMException) return false
      throw error
    }
  })
  assert.equal(await readFile(log, 'utf8'), '')
  assert.equal((await fetch(`${url}/v1/models`)).status, 401)
  assert.equal((await fetch(`${url}/v1/models`, { headers: { authorization: 'Bearer local' } })).status, 401)
  assert.equal(await readFile(log, 'utf8'), '')
  const conflict = spawn('llama-swap', ['-config', config, '-listen', `127.0.0.1:${String(port)}`], { stdio: 'ignore' })
  const [status] = await once(conflict, 'exit')
  assert.notEqual(status, 0)
  for (const alias of [ALIASES[0], ALIASES[1], ALIASES[0]]) {
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: alias, messages: [{ role: 'user', content: 'test' }] }),
      signal: AbortSignal.timeout(15000),
    })
    assert.equal(response.status, 200)
    assert.match(await response.text(), new RegExp(alias, 'u'))
  }
  await until(async () => (await readFile(log, 'utf8')).split('\n').filter(line => line.startsWith('stop ')).length === 3)
  const events = (await readFile(log, 'utf8')).trim().split('\n')
  assert.deepEqual(events.map(line => line.split(' ').slice(0, 2).join(' ')), [
    `start ${ALIASES[0]}`, `stop ${ALIASES[0]}`, `start ${ALIASES[1]}`, `stop ${ALIASES[1]}`, `start ${ALIASES[0]}`, `stop ${ALIASES[0]}`,
  ])
  for (const line of events.filter(line => line.startsWith('start '))) {
    assert.throws(() => process.kill(Number(line.split(' ')[2]), 0), { code: 'ESRCH' })
  }
  const reload = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: ALIASES[1], messages: [{ role: 'user', content: 'reload' }] }),
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(reload.status, 200)
  await reload.body?.cancel()
  assert.equal((await fetch(`${url}/api/models/unload`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })).status, 200)
  await until(async () => (await readFile(log, 'utf8')).split('\n').filter(line => line.startsWith('stop ')).length === 4)
})

test('watchdog supervisor kills and reaps a real process on ceiling breach', { timeout: 10000 }, async () => {
  const result = await supervise({
    command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], fd: 2, lease: 'a'.repeat(32), killAfter: 0,
    watch: async () => stopReason({ memory: [32768, 28000], allocations: { ['a'.repeat(32)]: 28000 } }, 'a'.repeat(32)),
  })
  assert.match(result.stopped ?? '', /27 GiB/u)
  assert.notEqual(result.code, 0)
})

test('entry point refuses unleased engines and preflight failures never reserve the GPU', async t => {
  const main = fileURLToPath(new URL('./main.ts', import.meta.url))
  const env = { ...process.env, GPU_LEASE_ID: '', MODEL_LOAD_ROOT: '' }
  await assert.rejects(execute(process.execPath, [main, 'engine', ALIASES[0], '12345'], { env }), /requires GPU and model leases/u)
  const directory = await mkdtemp(join(tmpdir(), 'a3b-preflight-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'local-models'), `#!${process.execPath}\nprocess.exit(1)\n`, { mode: 0o700 })
  const marker = join(directory, 'incorrect-reservation')
  await writeFile(join(directory, 'gpu-run'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'bad')\n`, { mode: 0o700 })
  await assert.rejects(execute(process.execPath, [main, 'load', ALIASES[0], '12345'], {
    env: { ...env, PATH: directory },
  }), /local-models preflight/u)
  await assert.rejects(access(marker), { code: 'ENOENT' })
})
