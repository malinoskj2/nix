import assert from 'node:assert/strict'
import { mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { dense, fixture, generatedPrompt, modelFixtures, qwen4Files, until } from './launcher.fixture.ts'
import { hasCode } from './processes.ts'

const timeout = 75000
const oneShot = ['--model', 'regular', '--prompt-file', 'prompt.txt']

async function present(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

test('the one-shot CLI rejects Bonsai', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('qwen-prompt', ['--model', 'bonsai', '--prompt-file', 'unused']).result
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /invalid choice: 'bonsai'/u)
})

test('both launchers refuse the retired --moe before starting a server', { timeout }, async t => {
  const f = fixture(t)
  const prompt = await f.run('qwen-prompt', ['--model', 'uncensored', '--prompt-file', 'prompt.txt', '--moe']).result
  assert.equal(prompt.code, 2, prompt.stderr)
  assert.match(prompt.stderr, /unrecognized arguments: --moe/u)
  const chat = await f.run('qwen-opencode', ['--uncensored', '--moe']).result
  assert.equal(chat.code, 2, chat.stderr)
  assert.match(chat.stderr, /--moe is gone: use --uncensored/u)
  assert.equal(f.pids().length, 0)
})

test('a tiered Qwen prompt passes the selected model path through the supervised launch', { timeout }, async t => {
  const f = fixture(t)
  const [alias, filename] = modelFixtures.dense.regular
  const model = f.path(`selected/${alias}/${filename}`)
  await mkdir(f.path(`selected/${alias}`), { recursive: true })
  for (const file of qwen4Files) await writeFile(f.path(`selected/${alias}/${file}`), 'fake')
  f.json('catalog.json', { cacheTiers: {}, entries: { [alias]: { files: qwen4Files.map(target => ({ target, size: 4 })) } } })
  f.json('readiness.json', { entries: { [alias]: { status: 'missing' } } })
  const stub = `#!${process.execPath}
import assert from 'node:assert/strict'
import { join } from 'node:path'
const [, , action, rootFlag, root, alias, separator, executable, ...args] = process.argv
assert.equal(action, 'run')
assert.equal(rootFlag, '--root')
assert.equal(root, process.env.FIXTURE)
assert.equal(alias, ${JSON.stringify(alias)})
assert.equal(separator, '--')
process.execve(executable, [executable, ...args], { ...process.env, MODEL_LOAD_ROOT: join(root, 'selected') })
`
  await writeFile(f.path('bin/local-models'), stub, { mode: 0o700 })
  const result = await f.run('qwen-prompt', ['--prompt-file', 'prompt.txt'], { SCENARIO: 'one-shot' }).result
  assert.equal(result.code, 0, result.stderr)
  const { argv } = JSON.parse(f.read('server.json'))
  assert.equal(option(argv, '--model'), model)
  assert.equal(option(argv, '--mmproj'), f.path(`selected/${alias}/mmproj-BF16.gguf`))
  assert.equal(option(argv, '--ctx-size'), '262144')
  assert.equal(option(argv, '--cache-type-k'), 'q4_0')
  assert.equal(option(argv, '--cache-type-v'), 'q4_0')
  assert.equal(option(argv, '-ot'), 'per_layer_token_embd=CPU')
  assert.equal(option(argv, '--load-mode'), 'mmap')
  assert.equal(option(argv, '--lazy-mode'), 'on')
  assert.equal(option(argv, '--spec-type'), 'draft-mtp')
  assert.equal(option(argv, '--spec-draft-n-max'), '3')
  assert(f.settled())
})

test('both launchers lease the prepared Basalt pack and serve FP16 KV without a GGUF', { timeout }, async t => {
  const f = fixture(t)
  const alias = 'qwen4-35b-a3b-fp8'
  const pack = f.path('selected pack')
  await mkdir(pack, { recursive: true })
  await writeFile(join(pack, 'model.basalt'), 'prepared')
  const identity = 'basalt-0.7.2+convert-0123456789abcdef'
  await writeFile(join(pack, 'source.json'), JSON.stringify({ checkpoint: {}, basalt: identity }))
  f.json('catalog.json', { cacheTiers: {}, defaultStore: 'media', stores: { media: f.path('media') },
    entries: { [alias]: { enabled: true, files: [] } } })
  await writeFile(f.path('bin/local-models'), `#!${process.execPath}
import assert from 'node:assert/strict'
const [action, rootFlag, root, generated, canonical, separator, command, ...args] = process.argv.slice(2)
assert.equal(rootFlag, '--root')
assert.equal(root, process.env.FIXTURE)
assert.equal(generated, '--generated')
assert(canonical.startsWith(root + '/media/generated/basalt/${alias}/'))
const selected = ${JSON.stringify(pack)}
if (action === 'probe') process.stdout.write(selected)
else {
  assert.equal(action, 'run')
  assert.equal(separator, '--')
  process.execve(command, [command, ...args], { ...process.env, MODEL_GENERATED_PATH: selected })
}
`, { mode: 0o700 })
  const result = await f.run('qwen-prompt', oneShot, { SCENARIO: 'one-shot', QWEN_BASALT_PACK_IDENTITY: identity }).result
  assert.equal(result.code, 0, result.stderr)
  const { argv } = JSON.parse(f.read('server.json'))
  assert.equal(option(argv, '--model'), join(pack, 'model.basalt'))
  assert.equal(option(argv, '--kv'), 'fp16')
  assert(f.settled())
  await writeFile(f.path('servers'), '')
  await writeFile(f.path('supervisor.log'), '')
  const interactive = await f.startInteractive('cycle', [], { EXPECT_MODEL: join(pack, 'model.basalt'),
    QWEN_BASALT_PACK_IDENTITY: identity }).result
  assert.equal(interactive.code, 0, interactive.stderr)
  assert(f.settled())
})

function option(args: string[], name: string): string {
  const index = args.indexOf(name)
  const value = args[index + 1]
  assert(index !== -1 && value !== undefined, `Missing ${name}`)
  return value
}

for (const { variant, exit } of [
  { variant: 'regular', exit: 0 },
  { variant: 'uncensored', exit: 7 },
] as const) {
  test(`one shot preserves stdin, backend arguments, status and cleanup for ${variant}`, { timeout }, async t => {
    const f = fixture(t)
    const [alias, filename] = modelFixtures.dense[variant]
    const file = f.path(`by-name/${alias}/${filename}`)
    const result = await f.run('qwen-prompt', ['--model', variant, '--prompt-file', 'prompt.txt', '--supervised'],
      { SCENARIO: 'one-shot', EXIT_CODE: String(exit) }).result
    assert.equal(result.code, exit, result.stderr)
    assert.equal(result.stdout, '{"type":"text","part":{"text":"response"}}\n')
    assert.equal(f.read('prompt.capture'), generatedPrompt)
    const { argv } = JSON.parse(f.read('server.json'))
    assert.equal(option(argv, '--model'), file)
    if (variant === 'regular') {
      assert.equal(option(argv, '--ctx-size'), '262144')
      assert.equal(option(argv, '--parallel'), '1')
      assert.equal(option(argv, '--n-gpu-layers'), '99')
    } else {
      assert.equal(option(argv, '--max-context'), '262144')
      assert.equal(option(argv, '--kv'), 'int8')
      assert.equal(option(argv, '--max-running'), '1')
    }
    assert.equal(f.pids().length, 1)
    assert(f.settled(), 'a one-shot server survived its launcher')
  })
}

test('the one-shot launcher runs under its own supervisor without a GPU reservation', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('qwen-prompt', [...oneShot, '--project', '/legacy'], { SCENARIO: 'supervised' }).result
  assert.equal(result.code, 0, result.stderr)
  const argv: string[] = JSON.parse(f.read('supervised.json'))
  assert(!argv.includes('--vram') && !argv.includes('--exclusive'))
  assert(!f.maybeRead('gpu-run-called'))
  assert.equal(option(argv, '--kill-after'), '20')
  assert.equal(option(argv, '--timeout'), '1800')
  assert.equal(option(argv, '--prompt-file'), f.path('prompt.txt'))
  assert(argv.includes('--supervised'))
})

test('the supervised launcher verifies the OpenCode version before starting a backend', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('qwen-prompt', [...oneShot, '--supervised'], {
    SCENARIO: 'one-shot', OPENCODE_VERSION: 'opencode v3.0.0',
  }).result
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /OpenCode major version 3 has not been validated/u)
  assert.equal(f.pids().length, 0)
})

for (const [filename, inputTimeout, expectedTimeout] of [
  ['-draft 1', '1', '1'],
  ['prompt.txt', '١', '1'],
  ['--draft 2', ' +१_𝟵 ', '19'],
  ['-١', '１２', '12'],
] as const) {
  test(`one-shot argparse selects ${  JSON.stringify(filename)  } with timeout ${  JSON.stringify(inputTimeout)}`, { timeout }, async t => {
    const f = fixture(t)
    const prompt = `Selected generated argument fixture: ${  filename  }\n`
    await writeFile(f.path(filename), prompt)
    const result = await f.run('qwen-prompt', [
      '--model', 'uncensored', '--prompt-file', filename, '--timeout', inputTimeout,
    ], { SCENARIO: 'one-shot', EXIT_CODE: '7' }).result
    assert.equal(result.code, 7, result.stderr)
    assert.equal(f.read('prompt.capture'), prompt)
    const supervised = JSON.parse(f.read('supervised.json'))
    assert.equal(option(supervised, '--timeout'), expectedTimeout)
    assert.equal(option(supervised, '--prompt-file'), f.path(filename))
    const { argv } = JSON.parse(f.read('server.json'))
    assert.equal(option(argv, '--model'), f.path(join('by-name', ...dense)))
    assert.equal(option(argv, '--alias'), 'qwen')
    assert.equal(option(argv, '--max-context'), '262144')
    assert.equal(f.pids().length, 1)
    assert(f.settled())
  })
}

test('one-shot argparse distinguishes flags and Unicode decimal integer errors', { timeout }, async t => {
  const f = fixture(t)
  const cases = [
    [['--model', 'regular', '--prompt-file', '--timeout= 1'], /argument --prompt-file: expected one argument/u],
    [[...oneShot, '--timeout', '-١'], /--timeout must be positive/u],
    [[...oneShot, '--timeout', '①'], /argument --timeout: invalid int value/u],
  ] as const
  for (const [args, message] of cases) {
    const result = await f.run('qwen-prompt', args, { SCENARIO: 'one-shot' }).result
    assert.equal(result.code, 2, result.stderr)
    assert.match(result.stderr, message)
  }
  assert.equal(f.maybeRead('supervised.json'), '')
  assert.deepEqual(f.pids(), [])
})

test('a parent component after a symlink selects the target directory prompt', { timeout }, async t => {
  const f = fixture(t)
  await mkdir(f.path('target/subdir'), { recursive: true })
  await symlink('target/subdir', f.path('alias'))
  await writeFile(f.path('target/prompt.txt'), 'Intended generated fixture prompt\n')
  const argv = ['--model', 'regular', '--prompt-file', 'alias/../prompt.txt']
  const outer = await f.run('qwen-prompt', argv, { SCENARIO: 'supervised' }).result
  assert.equal(outer.code, 0, outer.stderr)
  assert.equal(option(JSON.parse(f.read('supervised.json')), '--prompt-file'), f.path('target/prompt.txt'))

  const result = await f.run('qwen-prompt', [...argv, '--supervised'], { SCENARIO: 'one-shot' }).result
  assert.equal(result.code, 0, result.stderr)
  assert.equal(f.read('prompt.capture'), 'Intended generated fixture prompt\n')
  assert(f.settled())
})

test('an earlier recognized option error takes precedence over help', { timeout }, async t => {
  const f = fixture(t)
  const malformed = [
    ['qwen-prompt', ['--model', 'bonsai'], /invalid choice/u],
    ['qwen-prompt', ['--timeout', 'bad'], /invalid int value/u],
    ['qwen-opencode', ['--idle-minutes=bad'], /invalid float value/u],
  ] as const
  for (const [command, args, message] of malformed) {
    const first = await f.run(command, [...args, '--help']).result
    assert.equal(first.code, 2, first.stderr)
    assert.match(first.stderr, message)
    const help = await f.run(command, ['--help', ...args]).result
    assert.equal(help.code, 0, help.stderr)
    assert.match(help.stdout, /^usage:/u)
  }
  for (const args of [['--unknown', '--help'], ['--help', '--timeout'], ['--help', '--m']]) {
    const help = await f.run('qwen-prompt', args).result
    assert.equal(help.code, 0, help.stderr)
    assert.match(help.stdout, /^usage:/u)
  }
})

test('one-shot execution timeout stops the harness and backend', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('qwen-prompt', [...oneShot, '--supervised', '--timeout', '1'], {
    SCENARIO: 'one-shot', HARNESS_DELAY: '30000',
  }).result
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /timed out after 1 seconds/u)
  assert.equal(f.read('prompt.capture'), generatedPrompt)
  assert.equal(f.pids().length, 1)
  assert(f.settled())
})

test('interactive idle unload stops and restarts the server, returning the harness status', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', undefined, { EXIT_CODE: '7' }).result
  assert.equal(result.code, 7, result.stderr)
  assert.deepEqual(f.events(), ['start', 'stop', 'start', 'stop'])
  assert.equal(f.pids().length, 2)
  assert(f.settled())
})

test('the default interactive launcher uses Qwen 4', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', [], { EXPECT_MODEL: modelFixtures.dense.regular[1] }).result
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /qwen4-35b-a3b loads on demand/u)
  assert.deepEqual(f.events(), ['start', 'stop', 'start', 'stop'])
  assert(f.settled())
})

test('Bonsai uses llama.cpp, unloads when idle and keeps its larger output limit', { timeout }, async t => {
  const f = fixture(t)
  const [alias, filename] = modelFixtures.bonsai
  const result = await f.startInteractive('cycle', ['--bonsai'], {
    EXPECT_MODEL: filename,
    EXPECT_DEFAULT: alias, EXPECT_SMALL: alias, EXPECT_OUTPUT: '16384',
  }).result
  assert.equal(result.code, 0, result.stderr)
  assert(f.settled())
  assert.deepEqual(f.events(), ['start', 'stop', 'start', 'stop'])
  assert(!(await present(f.path('pack.log'))))
})

test('client resets after keep-alive model listing stay out of terminal output', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('reset').result
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr)
  assert.match(result.stderr, /loads on demand/u)
  const logs = (await readdir(f.path('state/qwen-prompt'))).filter(name => name.endsWith('.log'))
  assert.equal(logs.length, 1)
  const log = f.read(`state/qwen-prompt/${logs.join('')}`)
  assert.match(log, /GET \/v1\/models/u)
  assert.doesNotMatch(log, /Traceback/u)
})

test('interactive rejects the retired --strata flag before starting a server', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', ['--strata']).result
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /--strata is gone: use --uncensored/u)
  assert.deepEqual(f.events(), [])
})

test('unready uncensored starts and builds nothing', { timeout }, async t => {
  const f = fixture(t)
  f.json('readiness.json', { entries: { [dense[0]]: { status: 'missing' } } })
  const result = await f.startInteractive('cycle').result
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /not ready; no download or fallback attempted/u)
  assert.deepEqual(f.events(), [])
  assert(!(await present(f.path('pack.log'))))
})

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGKILL'] as const) {
  test(`interactive ${signal} stops the active workload and closes OpenCode`, { timeout }, async t => {
    const f = fixture(t)
    const child = f.startInteractive('hold')
    await f.waitReady(child)
    assert(child.child.kill(signal))
    const result = await child.result
    if (signal === 'SIGKILL') assert.equal(result.signal, 'SIGKILL')
    else assert.equal(result.code, 130, result.stderr)
    await until(f.settled, () => f.maybeRead('supervisor.log'))
    assert.deepEqual(f.events(), ['start', 'stop'])
  })
}

for (const scenario of ['unload', 'active']) {
  test(`${scenario} reaps a TERM-resistant server before its supervisor exits`, { timeout }, async t => {
    const f = fixture(t)
    const child = f.startInteractive(scenario, undefined, { STUBBORN: 'yes', QWEN_SERVER_STOP_SECONDS: '1' })
    if (scenario === 'active') {
      await f.waitReady(child)
      assert(child.child.kill('SIGTERM'))
    }
    const result = await child.result
    assert.equal(result.code, scenario === 'active' ? 130 : 0, result.stderr)
    assert(f.tokens('stubborn').includes('ignored'))
    assert(f.settled())
    assert.deepEqual(f.tokens('reaped'), f.pids().map(String))
    assert.deepEqual(f.events(), ['start', 'stop'])
  })
}

test('interactive inside a reservation serves without crediting that lease', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', undefined, { GPU_LEASE_ID: 'outer' }).result
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(f.events(), ['start', 'stop', 'start', 'stop'])
  assert(f.settled())
})
