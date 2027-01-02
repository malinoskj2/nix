import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const program = process.env.ORCA_RESTART
const run = (args, env = {}) => spawnSync(program, args, { encoding: 'utf8', env: { HOME: '/nonexistent', ...env } })

test('refuses in a sandbox', () => {
  for (const args of [['--dry-run'], ['--confirm-owner-requested'], ['worker', '--plan', '/nonexistent']]) {
    const refused = run(args, { AGENT_SANDBOX_INSTANCE: '1' })
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /^orca-restart: refusing inside an agent sandbox: AGENT_SANDBOX_INSTANCE is set/)
    assert.equal(refused.stdout, '')
  }
})

test('--help explains the confirmation', () => {
  const help = run(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--confirm-owner-requested\s+Required for a real restart: Jesse asked for it/)
  assert.doesNotMatch(help.stdout, /\bworker\b/)
})

test('a value never turns into a confirmation', () => {
  for (const args of [['--confirm-owner-requested=false'], ['--confirm-owner-requested=true'], ['--delay'], ['--bogus'], ['--item', 'abc']]) {
    const refused = run(args, { AGENT_SANDBOX_INSTANCE: '1' })
    assert.equal(refused.status, 2, args.join(' '))
    assert.match(refused.stderr, /^orca-restart: /)
  }
})
