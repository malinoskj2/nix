import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import test from 'node:test'

import { fixture, modelFixtures } from './launcher.fixture.ts'
import { localEntries, needsLocalModels } from './local-models.ts'
import { additionalConfiguration } from './open-code.ts'
import { settings } from './settings.ts'

const timeout = 60000
const local = { SCENARIO: 'local', OPENCODE_LOCAL_MODELS: '1', EXIT_CODE: '5' }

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

test('every local model offers only the efforts the chat templates accept and defaults to xhigh', () => {
  const config = additionalConfiguration(1, 2, {
    a: { title: 'A', context: 10, output: 5 },
    s: { title: 'S', context: 10, output: 5, strata: true },
  })
  for (const provider of Object.values(config.providers)) {
    for (const model of Object.values(provider.models)) {
      assert.deepEqual(model.capabilities.reasoning.effort, ['low', 'medium', 'xhigh'])
      assert.equal(model.settings.reasoningEffort, 'xhigh')
    }
  }
})

test('Strata models get their own provider section served by the same port', () => {
  const config = additionalConfiguration(1234, 2, {
    a: { title: 'A', context: 10, output: 5 },
    'f-x': { title: 'Flash-Next 20G, 256k', context: 10, output: 5, strata: true },
  })
  assert.deepEqual(Object.keys(config.providers), ['local', 'local-strata'])
  assert.deepEqual(Object.keys(config.providers.local.models), ['a'])
  assert.equal(config.providers['local-strata']?.name, 'Local - Strata')
  assert.deepEqual(Object.keys(config.providers['local-strata']?.models ?? {}), ['f-x'])
  assert.equal(config.providers['local-strata']?.models['f-x']?.name, 'Local · Strata · Flash-Next 20G, 256k')
  assert.equal(config.providers['local-strata']?.settings.baseURL, config.providers.local.settings.baseURL)
  assert.deepEqual(Object.keys(additionalConfiguration(1, 2, { a: { title: 'A', context: 1, output: 1 } }).providers), ['local'])
})

test('ready models are listed and an unbuilt Strata pack is only noted as unbuilt', t => {
  const f = fixture(t)
  const { entries, skipped, unbuilt } = localEntries(settings(f.env))
  assert.deepEqual(Object.keys(entries).sort(), [modelFixtures.dense.regular[0], modelFixtures.dense.uncensored[0], modelFixtures.bonsai[0]].sort())
  assert.equal(entries[modelFixtures.bonsai[0]]?.bonsai, true)
  assert.deepEqual(skipped, [])
  assert.equal(unbuilt.length, 2)
})

test('a model that is not ready is skipped by name', t => {
  const f = fixture(t)
  f.json('readiness.json', { entries: {} })
  const { entries, skipped } = localEntries(settings(f.env))
  assert.deepEqual(Object.keys(entries), [])
  assert.equal(skipped.length, 5)
})

test('tiered OpenCode discovery asks the tier probe even with missing readiness and by-name paths', t => {
  const f = fixture(t)
  const [alias, filename] = modelFixtures.dense.regular
  f.json('catalog.json', { cacheTiers: {}, entries: { [alias]: { files: [{ target: filename, size: 4 }] } } })
  f.json('readiness.json', { entries: {} })
  rmSync(f.path(`by-name/${alias}`), { recursive: true })
  const command = `#!${process.execPath}
const [, , verb, rootFlag, root, alias] = process.argv
if (verb !== 'probe' || rootFlag !== '--root' || root !== process.env.FIXTURE || alias !== ${JSON.stringify(alias)}) {
  process.exitCode = 1
} else {
  process.stdout.write(root + '/warm/model\\n')
}
`
  writeFileSync(f.path('bin/local-models'), command, { mode: 0o755 })
  assert.equal(localEntries(settings(f.env)).entries[alias]?.model, f.path(`by-name/${alias}/${filename}`))
})

function captured(f: ReturnType<typeof fixture>) {
  return JSON.parse(f.read('local.capture')) as { argv: string[]; path: string; config: string | null; content: string | null }
}

for (const [name, env, argv] of [
  ['inside a GPU reservation', { GPU_LEASE_ID: 'lease' }, ['./project']],
  ['without a terminal', { OPENCODE_LOCAL_MODELS: undefined }, ['run', 'hi']],
  ['with local models switched off', { OPENCODE_LOCAL_MODELS: '0' }, ['./project']],
] as const) {
  test(`${name} opencode runs untouched and its exit code propagates`, { timeout }, async t => {
    const f = fixture(t)
    const result = await f.run('opencode-local', argv, { ...local, ...env }).result
    assert.equal(result.code, 5, result.stderr)
    assert.equal(result.stderr, '')
    const seen = captured(f)
    assert.deepEqual(seen.argv, argv)
    assert.equal(seen.content, null)
  })
}

test('unavailable local models fall back to plain opencode with one line', { timeout }, async t => {
  const f = fixture(t)
  f.json('readiness.json', { entries: {} })
  const result = await f.run('opencode-local', ['./project'], local).result
  assert.equal(result.code, 5, result.stderr)
  assert.match(result.stderr, /^opencode: local models unavailable: no local model is ready\n$/u)
  assert.deepEqual(captured(f).argv, ['./project'])
})

test('a broken OPENCODE_CONFIG_CONTENT is not overwritten and falls back', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('opencode-local', ['./project'], { ...local, OPENCODE_CONFIG_CONTENT: '{' }).result
  assert.equal(result.code, 5, result.stderr)
  assert.match(result.stderr, /local models unavailable/u)
  assert.equal(captured(f).content, '{')
})

test('local models merge into the existing config, keep the user PATH and run standalone', { timeout }, async t => {
  const f = fixture(t)
  const tools = f.path('tools')
  const result = await f.run('opencode-local', ['run', 'hi'], {
    ...local, QWEN_LOCAL_TOOLS: tools, OPENCODE_CONFIG: '/user/opencode.json',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'venice/x', providers: { venice: { name: 'V' } } }),
  }).result
  assert.equal(result.code, 5, result.stderr)
  assert.equal(result.stderr, '')
  const seen = captured(f)
  assert.deepEqual(seen.argv, ['run', '--standalone', 'hi'])
  assert.equal(seen.config, '/user/opencode.json')
  assert(!seen.path.split(':').includes(tools))
  const content = JSON.parse(seen.content ?? '') as { model: string; providers: Record<string, { models?: Record<string, { name: string }> }> }
  assert.equal(content.model, 'venice/x')
  assert.deepEqual(Object.keys(content.providers).sort(), ['local', 'venice'])
  assert(Object.values(content.providers['local']?.models ?? {}).every(model => model.name.startsWith('Local · ')))
})
