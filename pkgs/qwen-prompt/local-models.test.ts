import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { DEEPSEEK } from './deepseek.ts'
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

test('the local provider prefixes every model name and leaves the rest of the config alone', () => {
  const config = additionalConfiguration(1234, 2, { a: { title: 'A', context: 10, output: 5 } })
  assert.deepEqual(Object.keys(config), ['$schema', 'providers'])
  assert.equal(config.providers.local.name, 'Local')
  assert.equal(config.providers.local.models['a']?.name, 'Local · A')
  assert.throws(() => additionalConfiguration(1234, 3, {}), /not been validated/u)
})

test('local Qwen models offer only the efforts the chat templates accept and default to xhigh', () => {
  const config = additionalConfiguration(1, 2, {
    a: { title: 'A', context: 10, output: 5 },
    s: { title: 'S', context: 10, output: 5, provider: 'strata' },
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
    'f-x': { title: 'DeepSeek V4.1 Flash IQ2_XS', context: 10, output: 5, provider: 'strata' },
  })
  assert.deepEqual(Object.keys(config.providers), ['local', 'local-strata'])
  assert.deepEqual(Object.keys(config.providers.local.models), ['a'])
  assert.equal(config.providers['local-strata']?.name, 'Local - Strata')
  assert.deepEqual(Object.keys(config.providers['local-strata']?.models ?? {}), ['f-x'])
  assert.equal(config.providers['local-strata']?.models['f-x']?.name, 'Local · Strata · DeepSeek V4.1 Flash IQ2_XS')
  assert.equal(config.providers['local-strata']?.settings.baseURL, config.providers.local.settings.baseURL)
  assert.deepEqual(Object.keys(additionalConfiguration(1, 2, { a: { title: 'A', context: 1, output: 1 } }).providers), ['local'])
})

const deepseekFiles = [
  ...[1, 2, 3, 4, 5].map(index => `DeepSeek-V4.1-Flash-1017-GSQ-RCO-IQ2_XS-0000${String(index)}-of-00006.gguf`),
  'DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf',
  'DeepSeek-V4.1-Flash-1017-UD-Q8_K_XL-00001-of-00009.gguf',
]

function deepseekFixture(f: ReturnType<typeof fixture>, options: { enabled: boolean; status: string; complete: boolean }) {
  const catalog = JSON.parse(f.read('catalog.json'))
  const readiness = JSON.parse(f.read('readiness.json'))
  catalog.entries[DEEPSEEK] = { enabled: options.enabled, files: deepseekFiles.map(target => ({ target, size: 4 })) }
  readiness.entries[DEEPSEEK] = { status: options.status }
  f.json('catalog.json', catalog)
  f.json('readiness.json', readiness)
  mkdirSync(f.path(`by-name/${DEEPSEEK}`), { recursive: true })
  for (const file of options.complete ? deepseekFiles : deepseekFiles.slice(0, -1)) {
    writeFileSync(f.path(`by-name/${DEEPSEEK}/${file}`), 'fake')
  }
}

for (const [name, options] of [
  ['disabled', { enabled: false, status: 'ready', complete: true }],
  ['pending', { enabled: true, status: 'pending', complete: true }],
  ['incomplete', { enabled: true, status: 'ready', complete: false }],
] as const) {
  test(`${name} IQ2_XS is absent from discovery while Qwen stays available`, t => {
    const f = fixture(t)
    deepseekFixture(f, options)
    const { entries } = localEntries(settings(f.env))
    assert.equal(entries[DEEPSEEK], undefined)
    assert(entries[modelFixtures.dense.regular[0]])
  })
}

test('OpenCode lists IQ2_XS without loading it and routes the first streaming request to one unscheduled server', { timeout }, async t => {
  const f = fixture(t)
  deepseekFixture(f, { enabled: true, status: 'ready', complete: true })
  const overrides = { ...local, LOCAL_CHAT_MODEL: DEEPSEEK, STRATA_API_KEY: 'conflicting-key' }
  const listing = await f.run('opencode-local', ['models'], overrides).result
  assert.equal(listing.code, 5, listing.stderr)
  assert.partialDeepStrictEqual(JSON.parse(captured(f).content ?? ''), { providers: {
    'local-strata': { name: 'Local - Strata', models: { [DEEPSEEK]: {
      limit: { context: 65536, output: 1024 }, settings: { reasoningEffort: 'medium' },
      capabilities: { reasoning: { effort: ['low', 'medium'] } },
    } } },
    local: { models: { [modelFixtures.dense.regular[0]]: { limit: { context: 262144 } } } },
  } })
  assert.deepEqual(f.events(), [])
  await assert.rejects(stat(f.path('deepseek-pack.json')), { code: 'ENOENT' })
  const selected = f.path('media')
  await mkdir(selected)
  await rename(f.path(`by-name/${DEEPSEEK}`), join(selected, DEEPSEEK))
  f.json('catalog.json', { ...JSON.parse(f.read('catalog.json')), cacheTiers: {} })
  await writeFile(f.path('bin/local-models'), `#!${process.execPath}
import assert from 'node:assert/strict'
const [, , verb, rootFlag, root, alias, separator, program, ...args] = process.argv
assert.equal(rootFlag, '--root')
assert.equal(root, process.env.FIXTURE)
if (verb === 'probe') process.exit(alias === ${JSON.stringify(DEEPSEEK)} ? 0 : 1)
assert.equal(verb, 'run')
assert.equal(alias, ${JSON.stringify(DEEPSEEK)})
assert.equal(separator, '--')
process.execve(program, [program, ...args], { ...process.env, MODEL_LOAD_ROOT: ${JSON.stringify(selected)} })
`, { mode: 0o755 })
  const launch = await f.run('opencode-local', ['run', '--model', `local-strata/${DEEPSEEK}`, 'deepseek fixture'], overrides).result
  assert.equal(launch.code, 5, launch.stderr)
  assert.deepEqual(f.events(), ['start', 'stop'])
  assert(f.settled())
  assert((await stat(f.path('deepseek-server.json'))).isFile())
  const key = await readFile(f.path('deepseek-test-key'), 'utf8')
  assert(!launch.stdout.includes(key) && !launch.stderr.includes(key), 'session key leaked via terminal output')
  const logs = f.path('state/qwen-prompt')
  const files = await readdir(logs, { recursive: true })
  assert(files.some(file => file.endsWith('.log')))
  for (const file of files.filter(file => file.endsWith('.log'))) {
    assert(!(await readFile(join(logs, file), 'utf8')).includes(key), 'session key leaked via a log')
  }
  const pack: unknown = JSON.parse(f.read('deepseek-pack.json'))
  assert(pack && typeof pack === 'object' && 'pack' in pack && typeof pack.pack === 'string')
  await assert.rejects(stat(pack.pack), { code: 'ENOENT' })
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
        [modelFixtures.dense.regular[0]]: { name: 'Local · Qwen 4 35B-A3B', limit: { context: 262144, output: 4096 } },
        [modelFixtures.dense.uncensored[0]]: { name: 'Local · Qwen 4 35B-A3B Uncensored', limit: { context: 262144, output: 4096 } },
        [modelFixtures.bonsai[0]]: { name: 'Local · Ternary Bonsai 2.5 27B', limit: { context: 262144, output: 16384 } },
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

for (const ready of [false, true]) {
  test(`a missing picker model is refused when ${ready ? 'other local models are ready' : 'only cloud is ready'}`, { timeout }, async t => {
    const f = fixture(t)
    if (!ready) f.json('readiness.json', { entries: {} })
    const missing = ready ? 'local-strata/qwen4-35b-a3b' : 'local/qwen4-35b-a3b'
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

test('a conflicting CLI model stops before OpenCode starts or books GPU time', { timeout }, async t => {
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
