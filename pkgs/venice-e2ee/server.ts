import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { AttestationRejected, Attestor } from './attestation.ts'
import type { AttestorOptions, Enclave } from './attestation.ts'
import { ReplyKey, seal } from './envelope.ts'
import { isObject } from './json.ts'
import type { JsonObject } from './json.ts'
import { LostToolCall, readReply } from './reply.ts'
import type { ReplyEvent } from './reply.ts'
import { afterLostCall, readRequest, sealedBody, UnsupportedRequest } from './request.ts'
import type { ChatRequest } from './request.ts'

const MAX_BODY = 64 * 1024 * 1024
const KEEP_ALIVE_MS = 15_000
const TOOL_CALL_ATTEMPTS = 3

export type ProxyOptions = AttestorOptions

class UpstreamFailure extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string) {
    super(`Venice answered ${String(status)}`)
    this.status = status
    this.body = body
  }
}

async function readBody(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new UnsupportedRequest('the request is too large')
    chunks.push(chunk)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new UnsupportedRequest('the request is not JSON')
  }
  if (!isObject(parsed)) throw new UnsupportedRequest('the request is not a JSON object')
  return parsed
}

function failure(error: unknown): { status: number; type: string; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof UnsupportedRequest) return { status: 400, type: 'invalid_request_error', message }
  if (error instanceof AttestationRejected) {
    return { status: 403, type: 'attestation_rejected', message: `Nothing was sent: Venice's enclave failed verification, ${message}` }
  }
  return { status: 502, type: 'proxy_error', message }
}

export class Proxy {
  readonly #options: ProxyOptions
  readonly #attestor: Attestor

  constructor(options: ProxyOptions) {
    this.#options = options
    this.#attestor = new Attestor(options)
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? '/', 'http://proxy').pathname
    if (request.method !== 'POST' || path !== '/v1/chat/completions') {
      sendJson(response, 404, { error: { message: 'only POST /v1/chat/completions is served', type: 'invalid_request_error' } })
      return
    }
    // A browser page can reach loopback, but only with an Origin.
    if (request.headers.origin !== undefined) {
      sendJson(response, 403, { error: { message: 'browser requests are refused', type: 'invalid_request_error' } })
      return
    }
    const aborter = new AbortController()
    response.once('close', () => { aborter.abort() })
    try {
      const { authorization } = request.headers
      if (!authorization) throw new UnsupportedRequest('the request has no Venice API key')
      const chat = readRequest(await readBody(request))
      const events = this.#converse(chat, authorization, aborter.signal)
      const first = await events.next()
      if (chat.stream) await streamReply(response, chat.model, first, events)
      else await sendReply(response, chat.model, first, events)
    } catch (error) {
      if (aborter.signal.aborted) return
      this.#report(response, error)
    }
  }

  #report(response: ServerResponse, error: unknown): void {
    const { status, type, message } = failure(error)
    this.#options.log(`failed: ${message}`)
    const upstream = error instanceof UpstreamFailure ? error : undefined
    if (response.headersSent) {
      response.end(`data: ${JSON.stringify({ error: { message, type } })}\n\n`)
    } else if (upstream) {
      response.writeHead(upstream.status, { 'Content-Type': 'application/json' }).end(upstream.body)
    } else sendJson(response, status, { error: { message, type } })
  }

  async* #converse(chat: ChatRequest, authorization: string, signal: AbortSignal): AsyncGenerator<ReplyEvent> {
    let current = chat
    for (let attempt = 1; ; attempt += 1) {
      const key = new ReplyKey()
      const body = await this.#send(current, key, authorization, signal)
      try {
        yield* readReply(body, sealed => key.open(sealed), chat.tools)
        return
      } catch (error) {
        if (!(error instanceof LostToolCall) || attempt === TOOL_CALL_ATTEMPTS) throw error
        this.#options.log(`${error.message}, attempt ${String(attempt)}`)
        current = afterLostCall(current, error.written)
      }
    }
  }

  async #send(chat: ChatRequest, key: ReplyKey, authorization: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    const enclave = await this.#attestor.enclave(chat.model, authorization)
    try {
      return await this.#post(chat, enclave, key, authorization, signal)
    } catch (error) {
      if (!(error instanceof UpstreamFailure) || error.status !== 400) throw error
      // The enclave refuses fields sealed to a key it has replaced; only a changed key is worth a second try.
      await this.#attestor.forget(chat.model, enclave)
      const current = await this.#attestor.enclave(chat.model, authorization)
      if (current.publicKey.equals(enclave.publicKey)) throw error
      return this.#post(chat, current, key, authorization, signal)
    }
  }

  async #post(
    chat: ChatRequest, enclave: Enclave, key: ReplyKey, authorization: string, signal: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    const response = await fetch(`${this.#options.upstream}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
        'X-Venice-TEE-Client-Pub-Key': key.publicKeyHex,
        'X-Venice-TEE-Model-Pub-Key': enclave.publicKey.toString('hex'),
        'X-Venice-TEE-Signing-Algo': 'ecdsa',
      },
      body: JSON.stringify(sealedBody(chat, text => seal(text, enclave.publicKey))),
      signal,
    })
    if (!response.ok || !response.body) throw new UpstreamFailure(response.status, await response.text())
    return response.body
  }
}

function sendJson(response: ServerResponse, status: number, body: JsonObject): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

type Events = AsyncGenerator<ReplyEvent>
type First = IteratorResult<ReplyEvent, unknown>

async function* resumed(first: First, rest: Events): Events {
  if (first.done) return
  yield first.value
  yield* rest
}

async function streamReply(response: ServerResponse, model: string, first: First, rest: Events): Promise<void> {
  const envelope = { id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
  const send = (choices: JsonObject[], extra: JsonObject = {}) => {
    response.write(`data: ${JSON.stringify({ ...envelope, choices, ...extra })}\n\n`)
  }
  const delta = (content: JsonObject, finish: string | null = null) => { send([{ index: 0, delta: content, finish_reason: finish }]) }
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  // A long tool call is held back until it is complete.
  const keepAlive = setInterval(() => { response.write(': waiting\n\n') }, KEEP_ALIVE_MS)
  try {
    delta({ role: 'assistant', content: '' })
    for await (const event of resumed(first, rest)) {
      if (event.kind === 'usage') send([], { usage: event.usage })
      else if (event.kind === 'finish') {
        const calls = event.finish.calls.map((call, index) => ({
          index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
        }))
        if (calls.length > 0) delta({ tool_calls: calls })
        delta({}, event.finish.reason)
      } else if (event.delta.reasoning) delta({ reasoning_content: event.delta.reasoning })
      else delta({ content: event.delta.content })
    }
    response.end('data: [DONE]\n\n')
  } finally {
    clearInterval(keepAlive)
  }
}

async function sendReply(response: ServerResponse, model: string, first: First, rest: Events): Promise<void> {
  let content = ''
  let reasoning = ''
  let usage: JsonObject | undefined
  let finish: { reason: string; calls: JsonObject[] } = { reason: 'stop', calls: [] }
  for await (const event of resumed(first, rest)) {
    if (event.kind === 'usage') ({ usage } = event)
    else if (event.kind === 'finish') {
      finish = {
        reason: event.finish.reason,
        calls: event.finish.calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
      }
    } else {
      content += event.delta.content ?? ''
      reasoning += event.delta.reasoning ?? ''
    }
  }
  sendJson(response, 200, {
    id: `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant', content: content || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(finish.calls.length > 0 ? { tool_calls: finish.calls } : {}),
      },
      finish_reason: finish.reason,
    }],
    ...(usage ? { usage } : {}),
  })
}

/** Serves the proxy and calls `idle` once no request has run for `idleMs`. */
export function proxyServer(options: ProxyOptions, idleMs: number, idle: () => void): Server {
  const proxy = new Proxy(options)
  let active = 0
  let timer = setTimeout(idle, idleMs)
  return createServer((request, response) => {
    active += 1
    clearTimeout(timer)
    response.once('close', () => {
      active -= 1
      if (active === 0) {
        clearTimeout(timer)
        timer = setTimeout(idle, idleMs)
      }
    })
    void proxy.handle(request, response)
  })
}
