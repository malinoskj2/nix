import assert from 'node:assert/strict'
import { rm, symlink } from 'node:fs/promises'
import test from 'node:test'

import { forwardingReply, isCompactionRequest } from './canned-open-code.fixture.ts'
import { fixture, generatedPrompt, modelFixtures } from './launcher.fixture.ts'

const opencode = process.env['QWEN_TEST_OPENCODE']

test('the exact picker selection routes the first request to the 256k Bonsai profile', {
  timeout: 35000, skip: !opencode && 'Set QWEN_TEST_OPENCODE to the installed OpenCode 2.x binary',
}, async t => {
  assert(opencode)
  const f = fixture(t)
  const [alias, filename] = modelFixtures.bonsai
  const result = await f.run('opencode-local', ['run', '--auto', '--format', 'json', 'First request after picking Bonsai'], {
    SCENARIO: 'forwarding',
    HOME: f.root,
    QWEN_LOCAL_OPENCODE: opencode,
    OPENCODE_LOCAL_MODELS: '1',
    QWEN_OPENCODE_STARTUP_MODEL: `local/${alias}`,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: `local/${modelFixtures.dense.regular[0]}` }),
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
    EXPECT_VRAM: '20GiB',
  }).result
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert(result.stdout.includes(forwardingReply), result.stdout)
  const first: unknown = JSON.parse(f.read('api.ndjson').split('\n', 1)[0] ?? '')
  assert.partialDeepStrictEqual(first, { model: alias })
  assert.deepEqual(f.tokens('bookings'), ['20GiB'])
  assert(f.released())
})

test('installed qwen-prompt forwards generated stdin and tools through OpenCode 2 at 16k', {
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
    EXPECT_CONTEXT: '16384',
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
