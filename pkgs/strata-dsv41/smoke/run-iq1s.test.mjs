import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runSmoke } from './run-iq1s.mjs'

const stub = `
  import { createServer } from 'node:http'
  import { writeFileSync, appendFileSync } from 'node:fs'
  const [port, ready, mode, engine] = process.argv.slice(1)
  if (mode === 'startup') {
    process.on('SIGTERM', () => process.exit(0))
    setInterval(() => appendFileSync(engine, 'reading weights\\n'), 20)
  } else {
    const server = createServer((request, response) => {
      if (request.url === '/v1/models') {
        response.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash-ud-iq1-s' }] }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"42"}}]}\\n\\n')
      appendFileSync(engine, 'generated first token\\n')
      if (mode !== 'stall') response.end('data: [DONE]\\n\\n')
    })
    server.listen(Number(port), '127.0.0.1', () => writeFileSync(ready, '{}'))
    if (mode !== 'stubborn') process.on('SIGTERM', () => process.exit(0))
    else process.on('SIGTERM', () => {})
  }
`

async function fixture(t, mode) {
  const directory = await mkdtemp(join(tmpdir(), 'iq1s-smoke-'))
  let child
  let probe = 0
  const limits = { sample: 20, startup: 300, request: 200, shutdown: 250 }
  t.after(async () => {
    child?.kill('SIGKILL')
    await rm(directory, { recursive: true, force: true })
  })
  const result = await runSmoke({
    directory, limits,
    startServer({ port, ready, log, engineLog }) {
      child = spawn(process.execPath, ['--input-type=module', '-e', stub, String(port), ready, mode, engineLog],
        { stdio: ['ignore', log, log] })
      return child
    },
    group() {
      if (!child || child.exitCode !== null || child.signalCode) return []
      return [[String(child.pid), '1', '8192', 'D', 'engine']]
    },
    readProc(path) {
      throw Object.assign(new Error('Unavailable'), { code: path.endsWith('/io') ? 'EACCES' : 'ENOENT' })
    },
    gpu() {
      probe += 1
      if (probe < 3 || mode === 'no-telemetry') throw new Error('Telemetry unavailable')
      return { leaseMiB: 100, deviceMiB: 300 }
    },
    disk() { return { sectorsRead: 123 + probe } },
    onShutdownEscalation() {
      assert.equal(JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8')).forcedGroupCleanup, true)
      child.kill('SIGKILL')
    },
    boot: () => ({ budgetMiB: 1000 }),
  })
  const persisted = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'))
  assert.deepEqual(persisted, result)
  const samples = (await readFile(join(directory, 'progress.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { result, samples, child }
}

test('a startup deadline preserves GPU, RSS, and scratch progress when child procfs is unavailable', async t => {
  const { result, samples, child } = await fixture(t, 'startup')
  assert.equal(result.result, 'failed')
  assert.equal(result.failedStage, 'startup')
  assert.match(result.error, /TimeoutError/u)
  assert.equal(result.peakLeaseMiB, 100)
  assert.equal(result.peakRssMiB, 8)
  assert(Object.keys(result.unavailable).some(key => key.endsWith('(EACCES)')))
  assert(Object.keys(result.unavailable).some(key => key.endsWith('(ENOENT)')))
  assert(samples.some(sample => sample.engineLogBytes > 0 && sample.scratchIo.sectorsRead > 123))
  assert.equal(result.forcedGroupCleanup, false)
  assert.equal(child.exitCode, 0)
})

test('a streaming deadline after the first token keeps partial output and reaps the server', async t => {
  const { result, samples } = await fixture(t, 'stall')
  assert.equal(result.result, 'failed')
  assert.equal(result.failedStage, 'decode')
  assert.match(result.error, /TimeoutError/u)
  assert.equal(result.content, '42')
  assert(Number.isInteger(result.firstTokenMs))
  assert(samples.some(sample => sample.stage === 'decode' && sample.engineLogBytes > 0))
  assert.equal(result.serverExit, 0)
})

test('a complete bounded SSE answer and graceful shutdown pass', async t => {
  const { result } = await fixture(t, 'success')
  assert.equal(result.result, 'passed')
  assert.equal(result.content, '42')
  assert.equal(result.serverExit, 0)
})

test('missing GPU measurements remain unknown while fallback samples survive', async t => {
  const { result, samples } = await fixture(t, 'no-telemetry')
  assert.equal(result.result, 'passed')
  assert.equal(result.peakLeaseMiB, null)
  assert.equal(result.peakRssMiB, 8)
  assert(samples.some(sample => sample.vram === null && sample.scratchIo.sectorsRead > 123))
})

test('a stubborn server requests group cleanup only after saving the result', async t => {
  const { result } = await fixture(t, 'stubborn')
  assert.equal(result.result, 'failed')
  assert.equal(result.forcedGroupCleanup, true)
  assert.equal(result.content, '42')
})
