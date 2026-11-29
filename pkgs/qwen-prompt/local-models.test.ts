import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { fixture, modelFixtures } from './launcher.fixture.ts'
import { localEntries, needsLocalModels } from './local-models.ts'
import { additionalConfiguration } from './open-code.ts'
import { settings } from './settings.ts'

test('only chat-shaped invocations start the local models', () => {
  for (const argv of [[], ['--continue'], ['.'], ['/work/project'], ['run', 'hello'], ['serve'], ['web']]) {
    assert(needsLocalModels(argv), argv.join(' '))
  }
  for (const argv of [['--version'], ['run', '--help'], ['auth', 'login'], ['models'], ['mcp', 'list'], ['upgrade']]) {
    assert(!needsLocalModels(argv), argv.join(' '))
  }
})

test('the local provider prefixes every model name and leaves the rest of the config alone', () => {
  const config = additionalConfiguration(1234, 2, { a: { title: 'A', context: 10, output: 5 } })
  assert.deepEqual(Object.keys(config), ['$schema', 'providers'])
  assert.equal(config.providers.local.name, 'Local')
  assert.equal(config.providers.local.models['a']?.name, 'Local · A')
  assert.throws(() => additionalConfiguration(1234, 3, {}), /not been validated/u)
})

test('ready models are listed and a missing Strata pack is skipped with its remedy', t => {
  const f = fixture(t)
  const { entries, skipped } = localEntries(settings({ ...f.env, MODEL_ROOT: f.root }))
  assert.deepEqual(Object.keys(entries).sort(), [modelFixtures.dense.regular[0], modelFixtures.dense.uncensored[0], modelFixtures.bonsai[0]].sort())
  assert.equal(entries[modelFixtures.bonsai[0]]?.bonsai, true)
  assert.equal(skipped.length, 2)
  assert(skipped.every(note => note.includes('Flash-Next')))
})

test('a model that is not ready is skipped, not listed', t => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'x'), { recursive: true })
  f.json('readiness.json', { entries: {} })
  writeFileSync(join(f.root, 'unused'), '')
  const { entries, skipped } = localEntries(settings({ ...f.env, MODEL_ROOT: f.root }))
  assert.deepEqual(Object.keys(entries), [])
  assert.equal(skipped.length, 5)
})
