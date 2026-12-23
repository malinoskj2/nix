import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { fixture, modelFixtures } from './launcher.fixture.ts'
import { localEntries, needsLocalModels } from './local-models.ts'
import { additionalConfiguration } from './open-code.ts'
import { settings } from './settings.ts'

const timeout = 60000
const local = { SCENARIO: 'local', OPENCODE_LOCAL_MODELS: '1', EXIT_CODE: '5' }

test('only chat-shaped invocations start the local models', () => {
  for (const argv of [[], ['--continue'], ['.'], ['/work/project'], ['run', 'hello'], ['mini'], ['serve'], ['web'], ['acp']]) {
    assert(needsLocalModels(argv), argv.join(' '))
  }
  for (const argv of [['--version'], ['run', '--help'], ['auth', 'login'], ['models'], ['mcp', 'list'], ['upgrade']]) {
    assert(!needsLocalModels(argv), argv.join(' '))
  }
})

test('the local provider lists each model by its own name and leaves the rest of the config alone', () => {
  const config = additionalConfiguration(1234, 2, { a: { title: 'A', context: 10, output: 5 } })
  assert.deepEqual(Object.keys(config), ['$schema', 'providers'])
  assert.equal(config.providers.local.name, 'Local')
  assert.equal(config.providers.local.models['a']?.name, 'A')
  assert.throws(() => additionalConfiguration(1234, 3, {}), /not been validated/u)
})

test('local Qwen models offer only the efforts the chat templates accept and default to xhigh', () => {
  const config = additionalConfiguration(1, 2, {
    a: { title: 'A', context: 10, output: 5 },
    s: { title: 'S', context: 10, output: 5 },
  })
  for (const provider of Object.values(config.providers)) {
    for (const model of Object.values(provider.models)) {
      assert.deepEqual(model.capabilities.reasoning.effort, ['low', 'medium', 'xhigh'])
      assert.equal(model.settings.reasoningEffort, 'xhigh')
    }
  }
})

test('ready models are listed with the uncensored Qwen 4 pack on Basalt', t => {
  const f = fixture(t)
  const { entries, skipped } = localEntries(settings(f.env))
  assert.deepEqual(Object.keys(entries).sort(), [modelFixtures.dense.regular[0], modelFixtures.dense.uncensored[0], modelFixtures.bonsai[0]].sort())
  assert.equal(entries[modelFixtures.bonsai[0]]?.bonsai, true)
  const [alias, filename] = modelFixtures.dense.uncensored
  assert.equal(entries[alias]?.model, f.path(`by-name/${alias}/${filename}`))
  assert.equal(entries[alias]?.profile.backend.mode, 'basalt-model')
  assert.deepEqual(skipped, [])
})

test('a model that is not ready is skipped by name', t => {
  const f = fixture(t)
  f.json('readiness.json', { entries: {} })
  const { entries, skipped } = localEntries(settings(f.env))
  assert.deepEqual(Object.keys(entries), [])
  assert.equal(skipped.length, 3)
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
  const content: unknown = JSON.parse(seen.content ?? '')
  assert.partialDeepStrictEqual(content, {
    model: 'venice/x',
    providers: {
      venice: { name: 'V' },
      local: { models: {
        [modelFixtures.dense.regular[0]]: { name: 'Qwen 4 35B', limit: { context: 262144, output: 4096 } },
        [modelFixtures.dense.uncensored[0]]: { name: 'Qwen 4 35B Uncensored', limit: { context: 262144, output: 4096 } },
        [modelFixtures.bonsai[0]]: { name: 'Bonsai 2.5 27B', limit: { context: 262144, output: 16384 } },
      } },
    },
  })
})

test('CLI listing and piped ACP use the same configured local models', { timeout }, async t => {
  const f = fixture(t)
  const overrides = { ...local, OPENCODE_LOCAL_MODELS: undefined }
  const listing = await f.run('opencode-local', ['models'], overrides).result
  assert.equal(listing.code, 5, listing.stderr)
  const listed = captured(f)
  assert.deepEqual(listed.argv, ['models', '--standalone'])
  assert.match(listed.content ?? '', /"baseURL":"http:\/\/127\.0\.0\.1:0\/v1"/u)
  const acp = await f.run('opencode-local', ['acp'], overrides).result
  assert.equal(acp.code, 5, acp.stderr)
  const opened = captured(f)
  assert.deepEqual(opened.argv, ['acp'])
  assert.deepEqual(opened.content?.replace(/127\.0\.0\.1:\d+/u, '127.0.0.1:0'), listed.content)
  assert.deepEqual(f.events(), [])
})

test('a terminal selection overrides the configured primary agent and preserves its other settings', { timeout }, async t => {
  const f = fixture(t)
  const model = `local/${modelFixtures.dense.regular[0]}`
  const result = await f.run('opencode-local', ['--standalone', '--log-level', 'debug'], {
    ...local,
    QWEN_OPENCODE_STARTUP_MODEL: model,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ agents: { custom: { model: 'venice/existing', temperature: 0.5 } } }),
  }).result
  assert.equal(result.code, 5, result.stderr)
  const seen = captured(f)
  assert.deepEqual(seen.argv, ['--standalone', '--log-level', 'debug'])
  assert(seen.content?.includes(JSON.stringify({ custom: { model, temperature: 0.5 } })))
  assert(seen.content?.endsWith(`,"model":${JSON.stringify(model)}}`))
  assert.deepEqual(f.events(), [])
})

test('a picker model is still verified when OpenCode takes more than 5 seconds to start', { timeout }, async t => {
  const f = fixture(t)
  const model = `local/${modelFixtures.dense.regular[0]}`
  const result = await f.run('opencode-local', [], {
    ...local, QWEN_OPENCODE_STARTUP_MODEL: model, OPENCODE_START_DELAY: '6000',
  }).result
  assert.equal(result.code, 5, result.stderr)
  assert(captured(f).content?.includes(JSON.stringify({ custom: { model } })))
})

for (const ready of [false, true]) {
  test(`a missing picker model is refused when ${ready ? 'other local models are ready' : 'only cloud is ready'}`, { timeout }, async t => {
    const f = fixture(t)
    if (!ready) f.json('readiness.json', { entries: {} })
    const missing = ready ? 'local-other/qwen4-35b-a3b' : 'local/qwen4-35b-a3b'
    const result = await f.run('opencode-local', ['--prompt', 'Keep this prompt private'], {
      ...local, QWEN_OPENCODE_STARTUP_MODEL: missing,
    }).result
    assert.equal(result.code, 1)
    assert(result.stderr.includes(`Selected OpenCode model ${missing} is no longer available. Reselect`))
    assert.equal(f.maybeRead('local.capture'), '')
    assert.deepEqual(f.events(), [])
  })
}

test('an explicit server keeps the saved arguments and owns its own model selection', { timeout }, async t => {
  const f = fixture(t)
  const args = ['--server=https://opencode.example', '--log-level', 'debug']
  const result = await f.run('opencode-local', args, local).result
  assert.equal(result.code, 5, result.stderr)
  assert.deepEqual(captured(f).argv, args)
  assert.equal(captured(f).content, null)
  const selected = await f.run('opencode-local', args, {
    ...local, QWEN_OPENCODE_STARTUP_MODEL: 'local/qwen4-35b-a3b',
  }).result
  assert.equal(selected.code, 1)
  assert.match(selected.stderr, /Select the model in OpenCode when connecting with --server/u)
})

test('a conflicting CLI model stops before OpenCode starts', { timeout }, async t => {
  const f = fixture(t)
  const pick = { ...local, QWEN_OPENCODE_STARTUP_MODEL: 'local/qwen4-35b-a3b' }
  for (const args of [
    ['run', '--model', 'venice/qwen-3-6-plus'],
    ['run', '--model=venice/qwen-3-6-plus'],
    ['mini', '-m', 'venice/qwen-3-6-plus'],
    ['mini', '-m=venice/qwen-3-6-plus'],
    ['run', '-cm=venice/qwen-3-6-plus'],
    ['run', '--model'],
  ]) {
    const result = await f.run('opencode-local', args, pick).result
    assert.equal(result.code, 1, args.join(' '))
    assert.match(result.stderr, /model option conflicts with the Orca selection/u)
  }
  assert.equal(f.maybeRead('local.capture'), '')
  assert.deepEqual(f.events(), [])
})

test('a root TUI --model becomes the startup model in a private server config', { timeout }, async t => {
  const f = fixture(t)
  const model = `local/${modelFixtures.dense.regular[0]}`
  for (const [args, rest] of [
    [['--model', model, '--prompt', '-m'], ['--standalone', '--prompt', '-m']],
    [['-m', model, '-p', 'run'], ['--standalone', '-p', 'run']],
    [[`--model=${model}`, '--session', 'ses_1'], ['--standalone', '--session', 'ses_1']],
    [['-cm', model, '.'], ['--standalone', '-c', '.']],
  ] as const) {
    const result = await f.run('opencode-local', [...args], local).result
    assert.equal(result.code, 5, result.stderr)
    const seen = captured(f)
    assert.deepEqual(seen.argv, rest)
    assert.equal((JSON.parse(seen.content ?? '{}') as { model?: string }).model, model)
  }
  const matching = await f.run('opencode-local', ['-m', model], { ...local, QWEN_OPENCODE_STARTUP_MODEL: model }).result
  assert.equal(matching.code, 5, matching.stderr)
  assert.deepEqual(captured(f).argv, ['--standalone'])
  const twice = await f.run('opencode-local', ['-m', model, '--model', 'venice/kimi-k3'], local).result
  assert.equal(twice.code, 1)
  assert.match(twice.stderr, /two different --model values/u)
})

test('model flags preserve CLI intent without a pick and allow a matching pick or literal prompt', { timeout }, async t => {
  const f = fixture(t)
  for (const noPick of [['run', '-m=venice/qwen-3-6-plus', 'prompt'], ['mini', '-m=venice/qwen-3-6-plus', '--prompt', 'prompt']]) {
    const unchanged = await f.run('opencode-local', noPick, { ...local, OPENCODE_LOCAL_MODELS: undefined }).result
    assert.equal(unchanged.code, 5, unchanged.stderr)
    assert.deepEqual(captured(f).argv, noPick)
  }
  const model = 'local/qwen4-35b-a3b'
  for (const args of [['run', `--model=${model}#high`], ['run', '--', '--model=venice/qwen-3-6-plus']]) {
    const result = await f.run('opencode-local', args, { ...local, QWEN_OPENCODE_STARTUP_MODEL: model }).result
    assert.equal(result.code, 5, result.stderr)
    assert.deepEqual(captured(f).argv, ['run', '--standalone', ...args.slice(1)])
  }
})
