import assert from 'node:assert/strict'
import { mkdir, open, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import test from 'node:test'

import { dense, fixture, generatedPrompt, modelFixtures, moe, qwen4Files, until } from './launcher.fixture.ts'
import { hasCode, linux } from './processes.ts'
import { setTimeout as delay } from 'node:timers/promises'

const timeout = 75000
const oneShot = ['--model', 'regular', '--prompt-file', 'prompt.txt']
const moeOneShot = ['--model', 'uncensored', '--prompt-file', 'prompt.txt', '--moe']
const moeFlags = ['--uncensored', '--moe']
const moeEnv = { EXPECT_VRAM: '23GiB', EXPECT_CONTEXT: '262144', EXPECT_MODEL: moe[1], EXPECT_DEFAULT: 'flash-next-20g' }

async function present(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

test('the one-shot CLI rejects Bonsai in dense and MoE modes', { timeout }, async t => {
  const f = fixture(t)
  for (const mode of [[], ['--moe']]) {
    const result = await f.run('qwen-prompt', ['--model', 'bonsai', '--prompt-file', 'unused', ...mode]).result
    assert.equal(result.code, 2, result.stderr)
    assert.match(result.stderr, /invalid choice: 'bonsai'/u)
  }
})

test('both launchers require explicit uncensored selection for MoE', { timeout }, async t => {
  const f = fixture(t)
  const prompt = await f.run('qwen-prompt', [...oneShot, '--moe']).result
  assert.equal(prompt.code, 2, prompt.stderr)
  assert.match(prompt.stderr, /--moe requires --model uncensored/u)
  const chat = await f.run('qwen-opencode', ['--moe']).result
  assert.equal(chat.code, 2, chat.stderr)
  assert.match(chat.stderr, /--moe requires --uncensored/u)
  assert.equal(f.pids().length, 0)
})

test('a tiered Qwen prompt passes the selected model path through the GPU launch', { timeout }, async t => {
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
  const result = await f.run('qwen-prompt', ['--prompt-file', 'prompt.txt'], { SCENARIO: 'one-shot', EXPECT_VRAM: '27GiB' }).result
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
  assert(f.released())
})

test('both launchers lease the prepared Basalt pack and serve FP16 KV without a GGUF', { timeout }, async t => {
  const f = fixture(t)
  const alias = 'qwen4-35b-a3b-fp8'
  const pack = f.path('selected pack')
  await mkdir(pack, { recursive: true })
  await writeFile(join(pack, 'model.basalt'), 'prepared')
  await writeFile(join(pack, 'source.json'), JSON.stringify({ checkpoint: {}, basalt: basename(f.root) }))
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
  const result = await f.run('qwen-prompt', oneShot, { SCENARIO: 'one-shot' }).result
  assert.equal(result.code, 0, result.stderr)
  const { argv } = JSON.parse(f.read('server.json'))
  assert.equal(option(argv, '--model'), join(pack, 'model.basalt'))
  assert.equal(option(argv, '--kv'), 'fp16')
  assert(f.released())
  await writeFile(f.path('servers'), '')
  await writeFile(f.path('gpu.log'), '')
  const interactive = await f.startInteractive('cycle', [], { EXPECT_MODEL: join(pack, 'model.basalt') }).result
  assert.equal(interactive.code, 0, interactive.stderr)
  assert(f.released())
})

function option(args: string[], name: string): string {
  const index = args.indexOf(name)
  const value = args[index + 1]
  assert(index !== -1 && value !== undefined, `Missing ${name}`)
  return value
}

function checkStrata(config: { args: string[]; arch: string }, file: string, cache: string): void {
  const args = config.args
  const expected = {
    '--native': file,
    '--ple-gguf': file.replace('-00001-of-', '-00002-of-'),
    '--mtp': join(file, '../mtp/rt'),
    '--pack': cache,
    '--max-context': '16384',
    '--kv': 'int8',
    '--expert-cache': '5200',
    '--resident-budget-gib': '32',
    '--conversation-cache-mib': '4096',
    '--ple-io': 'direct',
  }
  for (const [key, value] of Object.entries(expected)) assert.equal(option(args, key), value)
  assert(args.includes('--resident-experts'))
  assert.equal(config.arch, 'qwen4exp')
}

for (const { mode, variant, exit } of [
  { mode: 'dense', variant: 'regular', exit: 0 },
  { mode: 'dense', variant: 'uncensored', exit: 7 },
  { mode: 'moe', variant: 'uncensored', exit: 5 },
] as const) {
  test(`one shot preserves stdin, backend arguments, status and cleanup for ${variant} ${mode}`, { timeout }, async t => {
    const f = fixture(t)
    const [alias, filename] = mode === 'moe' ? moe : modelFixtures.dense[variant]
    const file = f.path(`by-name/${alias}/${filename}`)
    const result = await f.run('qwen-prompt',
      ['--model', variant, '--prompt-file', 'prompt.txt', '--allocated', ...(mode === 'moe' ? ['--moe'] : [])],
      { GPU_LEASE_ID: 'test-double', SCENARIO: 'one-shot', EXIT_CODE: String(exit) }).result
    assert.equal(result.code, exit, result.stderr)
    assert.equal(result.stdout, '{"type":"text","part":{"text":"response"}}\n')
    assert.equal(f.read('prompt.capture'), generatedPrompt)
    const { argv, config } = JSON.parse(f.read('server.json'))
    if (mode === 'moe') {
      checkStrata(config, file, f.path(`cache/qwen-prompt/strata/${filename}`))
      assert(argv.includes('--offline'))
    } else {
      assert.equal(option(argv, '--ctx-size'), variant === 'regular' ? '262144' : '16384')
      assert.equal(option(argv, '--model'), file)
      assert.equal(option(argv, '--parallel'), '1')
      assert.equal(option(argv, '--n-gpu-layers'), '99')
    }
    assert.equal(f.pids().length, 1)
    assert(f.released(), 'a one-shot server survived its launcher')
  })
}

for (const [mode, booking] of [['dense', '27GiB'], ['moe', '23GiB']] as const) {
  test(`the one-shot launcher books ${booking} for ${mode}`, { timeout }, async t => {
    const f = fixture(t)
    const result = await f.run('qwen-prompt',
      [...(mode === 'moe' ? moeOneShot : oneShot), '--project', '/legacy'], { SCENARIO: 'booking' }).result
    assert.equal(result.code, 0, result.stderr)
    const argv: string[] = JSON.parse(f.read('booking.json'))
    assert.equal(option(argv, '--vram'), booking)
    assert.equal(option(argv, '--kill-after'), '20')
    assert.equal(option(argv, '--timeout'), '1800')
    assert.equal(option(argv, '--prompt-file'), f.path('prompt.txt'))
    assert.equal(argv.includes('--moe'), mode === 'moe')
    assert(argv.includes('--allocated'))
    const filename = mode === 'moe' ? moe[1] : modelFixtures.dense.regular[1]
    assert.equal((await present(f.path(`cache/qwen-prompt/strata/${filename}`))), mode === 'moe')
  })
}

test('the allocated launcher verifies the OpenCode version before starting a backend', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('qwen-prompt', [...oneShot, '--allocated'], {
    GPU_LEASE_ID: 'test-double', SCENARIO: 'one-shot', OPENCODE_VERSION: 'opencode v3.0.0',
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
    ], { SCENARIO: 'one-shot', EXIT_CODE: '7', EXPECT_VRAM: '26GiB' }).result
    assert.equal(result.code, 7, result.stderr)
    assert.equal(f.read('prompt.capture'), prompt)
    const booking = JSON.parse(f.read('booking.json'))
    assert.equal(option(booking, '--timeout'), expectedTimeout)
    assert.equal(option(booking, '--prompt-file'), f.path(filename))
    assert.equal(option(booking, '--vram'), '26GiB')
    const { argv } = JSON.parse(f.read('server.json'))
    assert.equal(option(argv, '--model'), f.path(join('by-name', ...dense)))
    assert.equal(option(argv, '--alias'), 'qwen')
    assert.equal(option(argv, '--ctx-size'), '16384')
    assert.equal(f.pids().length, 1)
    assert(f.released())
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
  assert.equal(f.maybeRead('booking.json'), '')
  assert.deepEqual(f.pids(), [])
})

test('a parent component after a symlink selects the target directory prompt', { timeout }, async t => {
  const f = fixture(t)
  await mkdir(f.path('target/subdir'), { recursive: true })
  await symlink('target/subdir', f.path('alias'))
  await writeFile(f.path('target/prompt.txt'), 'Intended generated fixture prompt\n')
  const argv = ['--model', 'regular', '--prompt-file', 'alias/../prompt.txt']
  const booking = await f.run('qwen-prompt', argv, { SCENARIO: 'booking' }).result
  assert.equal(booking.code, 0, booking.stderr)
  assert.equal(option(JSON.parse(f.read('booking.json')), '--prompt-file'), f.path('target/prompt.txt'))

  const result = await f.run('qwen-prompt', [...argv, '--allocated'], {
    GPU_LEASE_ID: 'test-double', SCENARIO: 'one-shot',
  }).result
  assert.equal(result.code, 0, result.stderr)
  assert.equal(f.read('prompt.capture'), 'Intended generated fixture prompt\n')
  assert(f.released())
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

test('the one-shot Flash-Next serve lock survives exec into gpu-run', { timeout }, async t => {
  const f = fixture(t)
  const child = f.run('qwen-prompt', moeOneShot, { SCENARIO: 'booking', BOOKING_HOLD: 'yes' })
  await until(() => Boolean(f.maybeRead('booking.json')), child.stderr)
  const file = await open(f.path('cache/qwen-prompt/strata/serve.lock'), 'r+')
  try {
    assert.equal(linux.lockFile(file.fd, true), false)
    assert(child.child.kill('SIGTERM'))
    assert.equal((await child.result).signal, 'SIGTERM')
    assert(linux.lockFile(file.fd, true))
  } finally {
    await file.close()
  }
})

test('one-shot execution timeout stops the harness and backend', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.run('qwen-prompt', [...oneShot, '--allocated', '--timeout', '1'], {
    GPU_LEASE_ID: 'test-double', SCENARIO: 'one-shot', HARNESS_DELAY: '30000',
  }).result
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /timed out after 1 seconds/u)
  assert.equal(f.read('prompt.capture'), generatedPrompt)
  assert.equal(f.pids().length, 1)
  assert(f.released())
})

test('interactive idle unload releases and reacquires, returning the harness status', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', undefined, { EXIT_CODE: '7', GPU_QUEUE_MS: '500' }).result
  assert.equal(result.code, 7, result.stderr)
  assert.deepEqual(f.events(), ['queued', 'acquire', 'release', 'queued', 'acquire', 'release'])
  assert.equal(f.pids().length, 2)
  assert(f.released())
})

test('the default interactive launcher uses Qwen 4 under a 27 GiB reservation', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', [], {
    EXPECT_VRAM: '27GiB', EXPECT_MODEL: modelFixtures.dense.regular[1],
  }).result
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /qwen4-35b-a3b loads on demand/u)
  assert.deepEqual(f.tokens('bookings'), ['27GiB', '27GiB'])
  assert(f.released())
})

test('interactive MoE serves the default profile and reuses the pack across sessions', { timeout }, async t => {
  const f = fixture(t)
  for (let index = 0; index < 2; index++) {
    await writeFile(f.path('gpu.log'), '')
    await writeFile(f.path('servers'), '')
    const result = await f.startInteractive('cycle', moeFlags, { ...moeEnv, GPU_QUEUE_MS: '500' }).result
    assert.equal(result.code, 0, result.stderr)
    assert(result.stderr.includes(moe[0]))
    assert(f.released())
    assert.equal(f.events().filter(event => event === 'acquire').length, 2)
  }
  assert.deepEqual(f.tokens('pack.log'), ['good'])
  assert.deepEqual(f.tokens('contexts').slice(0, 2), ['262144', '5200'])
})

test('switching profile rebooks VRAM and the small model uses the warm profile', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('switch', moeFlags, { ...moeEnv, EXPECT_VRAM: 'any', EXPECT_CONTEXT: 'any' }).result
  assert.equal(result.code, 0, result.stderr)
  assert(f.released())
  assert.deepEqual(f.tokens('bookings'), ['13GiB', '23GiB'])
  assert.deepEqual(f.tokens('contexts'), ['131072', '1650', '262144', '5200'])
})

test('Bonsai uses llama.cpp, releases its booking and keeps its larger output limit', { timeout }, async t => {
  const f = fixture(t)
  const [alias, filename] = modelFixtures.bonsai
  const result = await f.startInteractive('cycle', ['--bonsai'], {
    GPU_QUEUE_MS: '500', EXPECT_VRAM: '20GiB', EXPECT_MODEL: filename,
    EXPECT_DEFAULT: alias, EXPECT_SMALL: alias, EXPECT_OUTPUT: '16384',
  }).result
  assert.equal(result.code, 0, result.stderr)
  assert(f.released())
  assert.deepEqual(f.tokens('bookings'), ['20GiB', '20GiB'])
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

test('Flash-Next admission waits for another server to unlock', { timeout }, async t => {
  const f = fixture(t)
  const cache = f.path('cache/qwen-prompt/strata')
  await mkdir(cache, { recursive: true })
  const lock = await open(join(cache, 'serve.lock'), 'w')
  try {
    assert(linux.lockFile(lock.fd, true))
    const waiter = f.run('qwen-guard', ['--strata-lock', 'true'])
    await until(() => waiter.stderr().includes('Waiting for another Flash-Next to unload'))
    await delay(150)
    assert.equal(waiter.child.exitCode, null)
    linux.lockFile(lock.fd, false)
    const result = await waiter.result
    assert.equal(result.code, 0, result.stderr)
  } finally {
    await lock.close()
  }
})

test('interactive rejects the retired --strata flag before booking', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', ['--strata']).result
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /--moe/u)
  assert.deepEqual(f.events(), [])
})

for (const mode of ['dense', 'moe'] as const) {
  test(`unready ${mode} starts and builds nothing`, { timeout }, async t => {
    const f = fixture(t)
    const alias = mode === 'dense' ? dense[0] : moe[0]
    f.json('readiness.json', { entries: { [alias]: { status: 'missing' } } })
    const result = await f.startInteractive('cycle', mode === 'dense' ? undefined : moeFlags).result
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, /not ready; no download or fallback attempted/u)
    assert.deepEqual(f.events(), [])
    assert(!(await present(f.path('pack.log'))))
  })
}

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGKILL'] as const) {
  test(`interactive ${signal} releases the active workload and closes OpenCode`, { timeout }, async t => {
    const f = fixture(t)
    const child = f.startInteractive('hold')
    await f.waitReady(child)
    assert(child.child.kill(signal))
    const result = await child.result
    if (signal === 'SIGKILL') assert.equal(result.signal, 'SIGKILL')
    else assert.equal(result.code, 130, result.stderr)
    await until(f.released, () => f.maybeRead('gpu.log'))
    assert.deepEqual(f.events(), ['queued', 'acquire', 'release'])
  })
}

test('interactive shutdown cancels a queued request before acquiring', { timeout }, async t => {
  const f = fixture(t)
  const child = f.startInteractive('hold', undefined, { GPU_QUEUE_MS: '60000' })
  await until(() => f.events().includes('queued'), child.stderr)
  assert(child.child.kill('SIGTERM'))
  const result = await child.result
  assert.equal(result.code, 130, result.stderr)
  assert.deepEqual(f.events(), ['queued', 'cancel'])
  assert.deepEqual(f.pids(), [])
})

for (const scenario of ['unload', 'active']) {
  test(`${scenario} reaps a TERM-resistant server before releasing`, { timeout }, async t => {
    const f = fixture(t)
    const child = f.startInteractive(scenario, undefined, { STUBBORN: 'yes', QWEN_SERVER_STOP_SECONDS: '1' })
    if (scenario === 'active') {
      await f.waitReady(child)
      assert(child.child.kill('SIGTERM'))
    }
    const result = await child.result
    assert.equal(result.code, scenario === 'active' ? 130 : 0, result.stderr)
    assert(f.tokens('stubborn').includes('ignored'))
    assert(f.released())
    assert.deepEqual(f.tokens('reaped'), f.pids().map(String))
    assert.deepEqual(f.events(), ['queued', 'acquire', 'release'])
  })
}

test('interactive refuses to nest in a reservation', { timeout }, async t => {
  const f = fixture(t)
  const result = await f.startInteractive('cycle', undefined, { GPU_LEASE_ID: 'outer' }).result
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /Already inside a GPU reservation/u)
  assert.deepEqual(f.events(), [])
})
