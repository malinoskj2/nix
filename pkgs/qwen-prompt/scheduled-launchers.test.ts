import assert from 'node:assert/strict'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { alive, fixture, until } from './launcher.fixture.ts'

const scheduler = process.env['QWEN_TEST_SCHEDULER_BIN']

async function scheduledFixture(t: TestContext, bin: string) {
  const f = fixture(t)
  const directory = f.path('scheduler')
  await mkdir(directory)
  const script = `#!${process.execPath}\nprocess.exitCode = 97\n`
  await writeFile(f.path('bin/nvidia-smi'), script, { mode: 0o700 })

  const socket = createServer(peer => {
    peer.end('{"total_mib":32768,"used_mib":1000,"allocations_mib":{}}\n')
  })
  t.after(() => { socket.close() })
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(join(directory, 'telemetry.sock'), resolve)
  })

  await rm(f.path('bin/gpu-run'))
  await symlink(join(bin, 'gpu-run'), f.path('bin/gpu-run'))
  const env = {
    GPU_SCHEDULER_DIR: directory,
    AGENT_SANDBOX_INSTANCE: undefined,
    QWEN_SERVER_STOP_SECONDS: '1',
    STUBBORN: 'yes',
    SCHEDULER_FIXTURE: 'yes',
  }
  const jobs = async () => {
    const status = await f.run(join(bin, 'gpu-status'), ['--json'], env).result
    assert.equal(status.code, 0, status.stderr)
    const data: unknown = JSON.parse(status.stdout)
    assert(data && typeof data === 'object' && 'jobs' in data && Array.isArray(data.jobs))
    assert('memory' in data && data.memory && typeof data.memory === 'object')
    assert('attribution_available' in data.memory && data.memory.attribution_available === true)
    return data.jobs as { state: string; vram_mib: number }[]
  }
  return { f, env, jobs }
}

for (const scenario of ['unload', 'active']) {
  test(`packaged scheduler releases only after reaping a TERM-resistant backend during ${scenario}`, {
    timeout: 75000, skip: !scheduler && 'Set QWEN_TEST_SCHEDULER_BIN to the packaged scheduler directory',
  }, async t => {
    assert(scheduler)
    const { f, env, jobs } = await scheduledFixture(t, scheduler)
    const launcher = f.startInteractive(scenario, undefined, env)
    await until(() => f.pids().length === 1, launcher.stderr)
    const [pid] = f.pids()
    assert(pid)
    const running = await jobs()
    assert.equal(running.length, 1)
    assert.equal(running[0]?.state, 'running')
    assert.equal(running[0]?.vram_mib, 26 * 1024)

    if (scenario === 'active') {
      await f.waitReady(launcher)
      assert(launcher.child.kill('SIGTERM'))
    }
    const deadline = performance.now() + 30000
    while ((await jobs()).length) {
      assert(performance.now() < deadline, launcher.stderr())
      await delay(50)
    }
    assert(!alive(pid), 'the reservation cleared while the server was still alive')
    assert(f.tokens('stubborn').includes('ignored'))
    const result = await launcher.result
    assert.equal(result.code, scenario === 'active' ? 130 : 0, result.stderr)
  })
}
