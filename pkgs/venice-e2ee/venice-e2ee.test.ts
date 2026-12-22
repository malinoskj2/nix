import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { signingAddress } from './attestation.ts'
import type { TdxReport, Verifiers } from './attestation.ts'
import { ReplyKey, seal } from './envelope.ts'
import type { JsonObject } from './json.ts'
import type { Policy } from './policy.ts'
import { proxyServer } from './server.ts'
import { parseToolCalls, renderToolCalls, ToolCallSplitter } from './tools.ts'

const MODEL = 'e2ee-test'
const SECRET = 'zebra-secret'
const COMPOSE = 'c0'.repeat(32)
const POLICY: Policy = {
  measurements: [{ mrtd: 'm', rtmr0: '0', rtmr1: '1', rtmr2: '2' }],
  appId: 'aa', keyProvider: 'bb', tcbStatuses: ['UpToDate'],
}
const TOOL = {
  type: 'function',
  function: { name: 'read', description: `${SECRET} tool`, parameters: { type: 'object', properties: { path: { type: 'string' } } } },
}

const hash = (...parts: (Buffer | string)[]) => parts.reduce((sum, part) => sum.update(part), createHash('sha384')).digest()

function bootLog(appId: string): { log: JsonObject[]; rtmr3: string } {
  const events: [string, Buffer][] = [
    ['app-id', Buffer.from(appId, 'hex')], ['compose-hash', Buffer.from(COMPOSE, 'hex')],
    ['key-provider', Buffer.from(JSON.stringify({ name: 'kms', id: 'bb' }))], ['system-ready', Buffer.alloc(0)],
  ]
  let register: Buffer = Buffer.alloc(48)
  const log = events.map(([event, payload]) => {
    const type = Buffer.from([1, 0, 0, 8])
    register = hash(register, hash(type, ':', event, ':', payload))
    return { imr: 3, event_type: type.readUInt32LE(), event, event_payload: payload.toString('hex') }
  })
  return { log, rtmr3: register.toString('hex') }
}

interface Fake {
  report?: Partial<TdxReport>
  staleNonce?: boolean
  otherKey?: boolean
  appId?: string
  gpus?: () => Promise<number>
  replies?: ((seal: (text: string) => string) => JsonObject[])[]
}

async function start(t: TestContext, fake: Fake = {}) {
  let key = new ReplyKey()
  let attestations = 0
  const posts: { raw: string; headers: NodeJS.Dict<string | string[]>; messages: { role: string; content: string }[] }[] = []
  const replies = [...fake.replies ?? []]
  let report: TdxReport | undefined

  const venice = createServer((request, response) => void (async () => {
    const url = new URL(request.url ?? '', 'http://venice')
    if (url.pathname === '/tee/attestation') {
      attestations += 1
      const nonce = fake.staleNonce ? '00'.repeat(32) : url.searchParams.get('nonce') ?? ''
      const bound = fake.otherKey ? new ReplyKey() : key
      const { log, rtmr3 } = bootLog(fake.appId ?? 'aa')
      report = {
        status: 'UpToDate', tdAttributes: Buffer.alloc(8), mrtd: 'm', mrConfigId: `01${COMPOSE}`, rtmrs: ['0', '1', '2', rtmr3],
        reportData: Buffer.concat([
          Buffer.from(signingAddress(Buffer.from(bound.publicKeyHex, 'hex')), 'hex'), Buffer.alloc(12), Buffer.from(nonce, 'hex'),
        ]),
        ...fake.report,
      }
      response.end(JSON.stringify({
        signing_key: key.publicKeyHex, intel_quote: '00', event_log: log, nvidia_payload: JSON.stringify({ nonce }),
      }))
      return
    }
    let raw = ''
    for await (const chunk of request) raw += String(chunk)
    if (request.headers['x-venice-tee-model-pub-key'] !== key.publicKeyHex) {
      response.writeHead(400).end('{"error":"wrong key"}')
      return
    }
    const body = JSON.parse(raw) as { messages: { role: string; content: string }[] }
    posts.push({ raw, headers: request.headers, messages: body.messages.map(message => ({ ...message, content: key.open(message.content) })) })
    const client = Buffer.from(String(request.headers['x-venice-tee-client-pub-key']), 'hex')
    const deltas = replies.shift()?.(text => seal(text, client)) ?? [{ content: seal('hello', client) }]
    for (const delta of deltas) response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`)
    response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":3}}\n\ndata: [DONE]\n\n')
  })())
  venice.listen(0, '127.0.0.1')
  await once(venice, 'listening')

  const verifiers: Verifiers = {
    quote: () => report ? Promise.resolve(report) : Promise.reject(new Error('no quote')),
    gpus: fake.gpus ?? (() => Promise.resolve(8)),
  }
  const upstream = `http://127.0.0.1:${String((venice.address() as AddressInfo).port)}`
  const proxy = proxyServer({ upstream, policy: POLICY, ttlMs: 60_000, verifiers, log: () => undefined }, 60_000, () => undefined)
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => { for (const server of [proxy, venice]) { server.close(); server.closeAllConnections() } })

  const chat = async (body: JsonObject, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}/v1/chat/completions`, {
      method: 'POST', headers: { Authorization: 'Bearer key', ...headers }, body: JSON.stringify({ model: MODEL, ...body }),
    })
    return { status: response.status, text: await response.text() }
  }
  return { chat, posts, attestations: () => attestations, rotateKey: () => { key = new ReplyKey() } }
}

const question = { messages: [{ role: 'user', content: SECRET }] }

void test('nothing said or offered as a tool leaves in plaintext', async (t) => {
  const { chat, posts } = await start(t)
  const reply = await chat({
    messages: [
      { role: 'system', content: SECRET },
      { role: 'system', content: SECRET },
      { role: 'user', content: [{ type: 'text', text: SECRET }] },
      { role: 'assistant', content: null, reasoning_content: SECRET, tool_calls: [{ id: '1', type: 'function', function: { name: 'read', arguments: `{"path":"${SECRET}"}` } }] },
      { role: 'tool', tool_call_id: '1', content: `["${SECRET}"]` },
    ],
    tools: [TOOL], prompt_cache_key: SECRET, user: SECRET, temperature: 0.5,
  })
  assert.equal(reply.status, 200)
  const [post] = posts
  assert.ok(post)
  assert.doesNotMatch(post.raw, /zebra|"read"|tool_calls/u)
  assert.deepEqual(Object.keys(JSON.parse(post.raw) as object).sort(), ['messages', 'model', 'stream', 'stream_options', 'temperature'])
  assert.deepEqual(post.messages.map(message => message.role), ['system', 'user', 'assistant', 'user'])
  assert.match(post.messages[0]?.content ?? '', /zebra-secret tool/u)
  assert.match(post.messages[2]?.content ?? '', /"do":"read","with":\{"path":"zebra-secret"\}/u)
  assert.match(post.messages[3]?.content ?? '', /<tool_result>\["zebra-secret"\]<\/tool_result>/u)
})

void test('an option that would leak text is refused, not sent', async (t) => {
  const { chat, posts } = await start(t)
  const reply = await chat({ ...question, stop: [SECRET] })
  assert.equal(reply.status, 400)
  assert.equal(posts.length, 0)
})

void test('browser pages are refused', async (t) => {
  const { chat } = await start(t)
  assert.equal((await chat(question, { Origin: 'https://example.com' })).status, 403)
})

const REJECTED: Record<string, Fake> = {
  'a debug enclave': { report: { tdAttributes: Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]) } },
  'an outdated CPU': { report: { status: 'OutOfDate' } },
  'an unknown OS image': { report: { mrtd: 'x' } },
  'an event log that does not match': { report: { rtmrs: ['0', '1', '2', 'x'] } },
  'another app definition': { report: { mrConfigId: '01ff' } },
  'another app': { appId: 'cc' },
  'a replayed quote': { staleNonce: true },
  'a key the quote does not name': { otherKey: true },
  'rejected GPUs': { gpus: () => Promise.reject(new Error('rejected')) },
}
for (const [name, fake] of Object.entries(REJECTED)) {
  void test(`nothing is sent to ${name}`, async (t) => {
    const { chat, posts } = await start(t, fake)
    const reply = await chat(question)
    assert.ok(reply.status >= 400)
    assert.equal(posts.length, 0)
  })
}

void test('attestation is cached until the key changes', async (t) => {
  const { chat, attestations, rotateKey } = await start(t)
  await chat(question)
  await chat(question)
  assert.equal(attestations(), 1)
  rotateKey()
  assert.equal((await chat(question)).status, 200)
  assert.equal(attestations(), 2)
})

for (const delta of [{ content: 'plain text' }, { content: randomBytes(120).toString('hex') }, { tool_calls: [{ index: 0 }] }]) {
  void test(`a reply the enclave did not seal is an error: ${Object.keys(delta)[0] ?? ''}`, async (t) => {
    const { chat } = await start(t, { replies: [() => [delta]] })
    assert.equal((await chat(question)).status, 502)
  })
}

void test('an action block becomes a tool call', async (t) => {
  const { chat } = await start(t, { replies: [seal => ['Reading.\n\n``', '`action\n[{"do":"read",', '"with":{"path":"/a"}}]\n```'].map(content => ({ content: seal(content) }))] })
  const { choices } = JSON.parse((await chat({ ...question, tools: [TOOL] })).text) as { choices: [{ finish_reason: string; message: { content: string; tool_calls: [{ function: unknown }] } }] }
  assert.equal(choices[0].finish_reason, 'tool_calls')
  assert.equal(choices[0].message.content, 'Reading.')
  assert.deepEqual(choices[0].message.tool_calls[0].function, { name: 'read', arguments: '{"path":"/a"}' })
})

void test('a call the enclave deleted is asked for again', async (t) => {
  const { chat, posts } = await start(t, {
    replies: [
      seal => [{ content: seal('Reading.') }, {}, {}, {}, {}],
      seal => [{ content: seal('```action\n[{"do":"read","with":{}}]\n```') }],
    ],
  })
  const reply = await chat({ ...question, tools: [TOOL], stream: true })
  assert.match(reply.text, /"tool_calls":\[\{"index":0/u)
  assert.equal(posts[1]?.messages.at(-2)?.content, 'Reading.')
})

void test('tool calls survive rendering and parsing', () => {
  const call = { id: '1', name: 'write', arguments: JSON.stringify({ content: 'a\n```action\n"b"\\\n```\n', n: 1 }) }
  const [parsed] = parseToolCalls(renderToolCalls([call])) ?? []
  assert.deepEqual({ ...parsed, id: '1' }, call)
  assert.equal(parseToolCalls('```action\n[{"do":"write","with":{"content":"a\nb"}}]\n```')?.[0]?.arguments, '{"content":"a\\nb"}')
  assert.equal(parseToolCalls('```action\n[{"do":'), undefined)
  const block = renderToolCalls([call])
  assert.equal(parseToolCalls(`${block}\n\nDone. Next:\n\n${renderToolCalls([{ ...call, name: 'bash' }])}`)?.map(({ name }) => name).join(), 'write')
})

void test('text without an action block streams through unchanged', () => {
  const splitter = new ToolCallSplitter([{ name: 'read', parameters: {} }])
  const text = 'Use ```sh\nls\n```  and `act`.\n\n```actions\nx\n```\n'
  const out = [...text].map(character => splitter.push(character)).join('') + splitter.finish().content
  assert.equal(out, text)
})
