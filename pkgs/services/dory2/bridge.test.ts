import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareChatPayload } from './bridge.ts'

const base = {
  model: 'dory2-4b-nvfp4',
  messages: [{ role: 'user', content: 'Hi' }],
}

function decode(body: unknown): Record<string, unknown> {
  const result = prepareChatPayload(body)
  assert('payload' in result, 'expected valid payload')
  const parsed: unknown = JSON.parse(result.payload.toString('utf8'))
  assert(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed), 'expected JSON object')
  return parsed
}

test('defaults omitted reasoning_effort to Dory efficient thinking', () => {
  const out = decode(base)
  assert.equal('reasoning_effort' in out, false)
  assert.deepEqual(out.chat_template_kwargs, { enable_thinking: true, medium_effort: true })
})

test('maps none, low, medium, and high reasoning_effort to chat_template_kwargs', () => {
  assert.deepEqual(decode({ ...base, reasoning_effort: 'none' }).chat_template_kwargs, {
    enable_thinking: false,
    medium_effort: false,
  })
  assert.deepEqual(decode({ ...base, reasoning_effort: 'low' }).chat_template_kwargs, {
    enable_thinking: true,
    medium_effort: true,
  })
  assert.deepEqual(decode({ ...base, reasoning_effort: 'medium' }).chat_template_kwargs, {
    enable_thinking: true,
    medium_effort: true,
  })
  assert.deepEqual(decode({ ...base, reasoning_effort: 'high' }).chat_template_kwargs, {
    enable_thinking: true,
    medium_effort: false,
  })
})

test('preserves explicit caller chat_template_kwargs without turning on medium_effort when thinking is off', () => {
  assert.deepEqual(
    decode({ ...base, chat_template_kwargs: { enable_thinking: false, truncate_history_thinking: false } })
      .chat_template_kwargs,
    { enable_thinking: false, medium_effort: false, truncate_history_thinking: false },
  )
  assert.deepEqual(
    decode({ ...base, reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: true, medium_effort: true } })
      .chat_template_kwargs,
    { enable_thinking: true, medium_effort: true },
  )
})

test('rejects invalid payloads and non-text parts', () => {
  assert.deepEqual(prepareChatPayload({ model: 'other', messages: [] }), { error: 'Expected Dory chat messages' })
  assert.deepEqual(
    prepareChatPayload({
      model: 'dory2-4b-nvfp4',
      messages: [{ role: 'user', content: [{ type: 'image_url', url: 'x' }] }],
    }),
    { error: 'Dory accepts text input only' },
  )
  assert.deepEqual(prepareChatPayload({ ...base, reasoning_effort: 123 }), { error: 'Invalid reasoning_effort' })
  assert.deepEqual(prepareChatPayload({ ...base, chat_template_kwargs: [] }), { error: 'Invalid chat_template_kwargs' })
})
