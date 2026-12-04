import assert from 'node:assert/strict'
import { rm, symlink } from 'node:fs/promises'
import test from 'node:test'

import { forwardingReply, isCompactionRequest } from './canned-open-code.fixture.ts'
import { fixture, generatedPrompt, modelFixtures, until } from './launcher.fixture.ts'
import { localEntries } from './local-models.ts'
import { opencodeMajor } from './open-code.ts'
import { settings } from './settings.ts'

const opencode = process.env['QWEN_TEST_OPENCODE']
const script = process.env['QWEN_TEST_SCRIPT']

test('accepts the OpenCode version banner when the terminal enables color', () => {
  assert.equal(opencodeMajor('\u001b[1mopencode\u001b[0m \u001b[2mv\u001b[0m\u001b[1m2.3.0\u001b[0m\n'), 2)
})

for (const [[alias, filename], booking, previous] of [
  [modelFixtures.bonsai, '20GiB', modelFixtures.dense.regular[0]],
  [modelFixtures.dense.regular, 'exclusive', modelFixtures.bonsai[0]],
] as const) {
  test(`the exact picker selection routes the first request to ${alias}`, {
    timeout: 35000, skip: !opencode && 'Set QWEN_TEST_OPENCODE to the installed OpenCode 2.x binary',
  }, async t => {
    assert(opencode)
    const f = fixture(t)
    const result = await f.run('opencode-local', ['run', '--auto', '--format', 'json', 'First request after picking a local model'], {
      SCENARIO: 'forwarding',
      HOME: f.root,
      QWEN_LOCAL_OPENCODE: opencode,
      OPENCODE_LOCAL_MODELS: '1',
      QWEN_OPENCODE_STARTUP_MODEL: `local/${alias}`,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: `local/${previous}` }),
      OPENCODE_DISABLE_MODELS_FETCH: 'true',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      TERM: 'dumb',
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1',
      EXPECT_CONTEXT: '262144',
      EXPECT_DEFAULT: alias,
      EXPECT_MODEL: filename,
      EXPECT_VRAM: booking,
    }).result
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert(result.stdout.includes(forwardingReply), result.stdout)
    const first: unknown = JSON.parse(f.read('api.ndjson').split('\n', 1)[0] ?? '')
    assert.partialDeepStrictEqual(first, { model: alias })
    assert.deepEqual(f.tokens('bookings'), [booking])
    assert(f.released())
  })
}

test('installed qwen-prompt forwards generated stdin and tools through OpenCode 2 at 256k', {
  timeout: 35000, skip: !opencode && 'Set QWEN_TEST_OPENCODE to the installed OpenCode 2.x binary',
}, async t => {
  assert(opencode)
  const f = fixture(t)
  const command = f.path('bin/opencode')
  await rm(command)
  await symlink(opencode, command)
  const result = await f.run('qwen-prompt', ['--model', 'regular', '--prompt-file', 'prompt.txt', '--timeout', '20', '--allocated'], {
    SCENARIO: 'forwarding',
    GPU_LEASE_ID: 'test-double',
    HOME: f.root,
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1',
    EXPECT_CONTEXT: '262144',
    EXPECT_MODEL: modelFixtures.dense.regular[1],
  }).result
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert(result.stdout.includes(forwardingReply), result.stdout)
  const requests = f.read('api.ndjson').trim().split('\n').map(line => {
    const request: unknown = JSON.parse(line)
    assert(request && typeof request === 'object' && 'messages' in request && Array.isArray(request.messages))
    const messages: unknown[] = request.messages
    return { messages, tools: 'tools' in request ? request.tools : undefined }
  })
  // OpenCode may compact the initial conversation if the installed tools fill its context budget.
  const hasOriginalPrompt = requests.some(({ messages }) => {
    const expected = isCompactionRequest(messages) ? `[User]: ${generatedPrompt}` : generatedPrompt
    return messages.some(message => message && typeof message === 'object' &&
      'role' in message && message.role === 'user' && 'content' in message && message.content === expected)
  })
  assert(hasOriginalPrompt, 'OpenCode must preserve the prompt bytes when it serializes the conversation')
  assert(requests.some(request => !isCompactionRequest(request.messages) &&
    Array.isArray(request.tools) && request.tools.length),
    'OpenCode must send coding tools to the backend')
  assert(f.released())
})

test('installed OpenCode mini sends a matching picker selection to its local backend and releases the reservation', {
  timeout: 60000, skip: (!opencode || !script) && 'Set QWEN_TEST_OPENCODE and QWEN_TEST_SCRIPT',
}, async t => {
  assert(opencode && script && process.env['QWEN_TEST_BIN'])
  const f = fixture(t)
  const [alias, filename] = modelFixtures.bonsai
  const model = `local/${alias}`
  const context = localEntries(settings(f.env)).entries[alias]?.profile.context
  assert(context)
  const prompt = 'Reply with the local fixture answer.'
  const launcher = f.run(script, ['-qec',
    'stty cols 120 rows 35 && printf "%s" "$$" > "$FIXTURE/mini.pid" && exec "$QWEN_TEST_BIN/opencode-local" mini --model "$QWEN_OPENCODE_STARTUP_MODEL" --prompt "$MINI_FIXTURE_PROMPT"',
    '/dev/null',
  ], {
    SCENARIO: 'forwarding', HOME: f.root, TERM: 'xterm-256color',
    MINI_FIXTURE_PROMPT: prompt,
    QWEN_LOCAL_OPENCODE: opencode, QWEN_OPENCODE_STARTUP_MODEL: model, QWEN_SERVER_STOP_SECONDS: '1',
    OPENCODE_LOCAL_MODELS: '1', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ['local'], small_model: model, warming: false }),
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
    EXPECT_CONTEXT: String(context), EXPECT_MODEL: filename, EXPECT_DEFAULT: alias, EXPECT_VRAM: 'any',
  }, 'pipe')
  let transcript = ''
  launcher.child.stdout?.on('data', (text: string) => { transcript = (transcript + text).slice(-4000) })
  await until(() => transcript.includes(forwardingReply) || launcher.child.exitCode !== null, () => transcript + launcher.stderr())
  assert(transcript.includes(forwardingReply), transcript + launcher.stderr())
  const first: unknown = JSON.parse(f.read('api.ndjson').split('\n', 1)[0] ?? '')
  assert(first && typeof first === 'object' && 'model' in first)
  assert.equal(first.model, alias)
  assert.deepEqual(f.events(), ['queued', 'acquire'])
  process.kill(Number(f.read('mini.pid')), 'SIGTERM')
  const result = await launcher.result
  assert.equal(result.code, 130, result.stdout + result.stderr)
  assert.deepEqual(f.events(), ['queued', 'acquire', 'release'])
  assert(f.released())
})
