import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { alive, fixture, until } from './launcher.fixture.ts'

const launchers = process.env['QWEN_TEST_BIN']

for (const scenario of ['unload', 'active']) {
  test(`the supervisor reaps a stubborn server during ${scenario}`, {
    timeout: 75000, skip: !launchers && 'Set QWEN_TEST_BIN',
  }, async t => {
    assert(launchers)
    const f = fixture(t)
    await rm(f.path('bin/qwen-supervise'))
    await symlink(join(launchers, 'qwen-supervise'), f.path('bin/qwen-supervise'))
    const env = { QWEN_SERVER_STOP_SECONDS: '1', STUBBORN: 'yes', REAL_SUPERVISOR: 'yes' }
    const launcher = f.startInteractive(scenario, undefined, env)
    await until(() => f.pids().length === 1, launcher.stderr)
    const [pid] = f.pids()
    assert(pid)

    if (scenario === 'active') {
      await f.waitReady(launcher)
      assert(launcher.child.kill('SIGTERM'))
    }
    const result = await launcher.result
    assert.equal(result.code, scenario === 'active' ? 130 : 0, result.stderr)
    assert(!alive(pid), 'the supervisor exited while the server was still alive')
    assert(f.tokens('stubborn').includes('ignored'))
  })
}

test('an interrupt reaches the server even from a shell that ignored it', {
  timeout: 75000, skip: !launchers && 'Set QWEN_TEST_BIN',
}, async () => {
  assert(launchers)
  const server = 'trap "exit 8" INT; echo up; while :; do sleep 0.05; done'
  const child = spawn('sh', [
    '-c', 'trap "" INT; exec "$@"', 'sh', join(launchers, 'qwen-supervise'), '--kill-after', '20', '--', 'sh', '-c', server,
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  await once(child.stdout, 'data')
  assert(child.kill('SIGINT'))
  const [code] = await once(child, 'exit')
  assert.equal(code, 8)
})
