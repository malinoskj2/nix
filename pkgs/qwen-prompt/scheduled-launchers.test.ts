import assert from 'node:assert/strict'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { alive, fixture, until } from './launcher.fixture.ts'

const scheduler = process.env['QWEN_TEST_SCHEDULER_BIN']
const launchers = process.env['QWEN_TEST_BIN']

interface Job { label: string; mode: string; state: string }

async function scheduledFixture(t: TestContext, bin: string, ours: string) {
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

  await rm(f.path('bin/qwen-supervise'))
  await symlink(join(ours, 'qwen-supervise'), f.path('bin/qwen-supervise'))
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
    return data.jobs as Job[]
  }
  return { f, env, jobs }
}

for (const scenario of ['unload', 'active']) {
  test(`a held exclusive lease neither delays nor sees the model server, which is reaped during ${scenario}`, {
    timeout: 75000, skip: (!scheduler || !launchers) && 'Set QWEN_TEST_SCHEDULER_BIN and QWEN_TEST_BIN',
  }, async t => {
    assert(scheduler && launchers)
    const { f, env, jobs } = await scheduledFixture(t, scheduler, launchers)
    const holder = f.run(join(scheduler, 'gpu-run'), ['--exclusive', '--name', 'held exclusive', '--', 'sleep', '120'], env)
    const deadline = performance.now() + 15000
    while (!(await jobs()).some(job => job.state === 'running')) {
      assert(performance.now() < deadline, holder.stderr())
      await delay(50)
    }

    const launcher = f.startInteractive(scenario, undefined, env)
    await until(() => f.pids().length === 1, launcher.stderr)
    const [pid] = f.pids()
    assert(pid)
    const held = await jobs()
    assert.deepEqual(held.map(job => [job.label, job.mode, job.state]), [['held exclusive', 'exclusive', 'running']])

    if (scenario === 'active') {
      await f.waitReady(launcher)
      assert(launcher.child.kill('SIGTERM'))
    }
    const result = await launcher.result
    assert.equal(result.code, scenario === 'active' ? 130 : 0, result.stderr)
    assert(!alive(pid), 'the supervisor exited while the server was still alive')
    assert(f.tokens('stubborn').includes('ignored'))
    assert(!f.maybeRead('gpu-run-called'))
    assert.deepEqual((await jobs()).map(job => job.label), ['held exclusive'])

    assert(holder.child.kill('SIGTERM'))
    await holder.result
  })
}
