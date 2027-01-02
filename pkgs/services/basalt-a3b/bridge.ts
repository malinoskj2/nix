import { request as upstreamRequest, createServer, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { serviceKey } from './key.ts'

export const LISTEN_PORT = 8742
export const MAX_BODY_BYTES = 128 * 1024 * 1024
const ROUTES = new Map([
  ['/v1/chat/completions', 'POST'],
  ['/v1/completions', 'POST'],
  ['/v1/models', 'GET'],
])
const FORWARDED = ['accept', 'content-type', 'content-length', 'user-agent'] as const
// The session names OpenCode sends that Basalt reads to return a turn to the slot holding its conversation.
const SESSION_HEADERS = ['x-opencode-session-id', 'x-opencode-session', 'x-session-id', 'x-session-affinity'] as const
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/u
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'trailer', 'te'])

export interface BridgeOptions {
  readonly runtime: string | undefined
  readonly upstreamPort?: number
  readonly clientPort?: number
}

class TooLarge extends Error {}

function limit(max: number): Transform {
  let received = 0
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
      received += chunk.length
      done(received > max ? new TooLarge('Request body too large') : null, chunk)
    },
  })
}

function refuse(response: ServerResponse, status: number, message: string): void {
  if (response.writableEnded) return
  if (response.headersSent) { response.destroy(); return }
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify({ error: { message } }))
}

function requestHeaders(incoming: IncomingHttpHeaders, key: string, port: number): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { host: `127.0.0.1:${String(port)}`, authorization: `Bearer ${key}` }
  for (const name of FORWARDED) {
    const value = incoming[name]
    if (value !== undefined) headers[name] = value
  }
  for (const name of SESSION_HEADERS) {
    const value = incoming[name]
    if (typeof value === 'string' && SESSION_ID.test(value)) headers[name] = value
  }
  return headers
}

// Sandboxes reach this over a Unix socket and never hold the host key: the bridge supplies it, but
// only for inference routes, never llama-swap's unload, log, upstream or UI endpoints.
export function createBridge(options: BridgeOptions): Server {
  const upstreamPort = options.upstreamPort ?? LISTEN_PORT
  const clientPort = options.clientPort ?? LISTEN_PORT
  const hosts = new Set([`127.0.0.1:${String(clientPort)}`, `localhost:${String(clientPort)}`])
  const server = createServer({ maxHeaderSize: 16384 }, (request, response) => {
    const url = request.url ?? ''
    const path = url.split('?', 1)[0] ?? ''
    if (!url.startsWith('/') || ROUTES.get(path) !== request.method) { refuse(response, 403, 'Route not available to sandboxes'); return }
    // A browser page in a sandbox could rebind a name to the sandbox's loopback; it would carry its own
    // Host and an Origin, which no inference client sends.
    if (!hosts.has(request.headers.host ?? '') || request.headers.origin !== undefined) {
      refuse(response, 403, 'Browser and rebound requests are refused'); return
    }
    const post = request.method === 'POST'
    const declared = Number(request.headers['content-length'] ?? 0)
    if (!Number.isSafeInteger(declared) || declared > MAX_BODY_BYTES) { refuse(response, 413, 'Request body too large'); return }
    serviceKey(options.runtime).then(key => {
      const upstream = upstreamRequest({
        host: '127.0.0.1', port: upstreamPort, method: request.method, path,
        headers: requestHeaders(request.headers, key, upstreamPort),
      })
      // Whichever side fails or leaves first ends the other, so a client never waits on a dead stream
      // and a departed client stops its generation.
      response.once('close', () => { if (!response.writableFinished) upstream.destroy() })
      upstream.once('response', reply => {
        const headers: OutgoingHttpHeaders = {}
        for (const [name, value] of Object.entries(reply.headers)) {
          if (!HOP_BY_HOP.has(name) && value !== undefined) headers[name] = value
        }
        response.writeHead(reply.statusCode ?? 502, headers)
        pipeline(reply, response).catch(() => { response.destroy(); upstream.destroy() })
      })
      upstream.on('error', () => { refuse(response, 502, 'Basalt listener unavailable') })
      if (!post) { request.resume(); upstream.end(); return }
      pipeline(request, limit(MAX_BODY_BYTES), upstream).catch((error: unknown) => {
        upstream.destroy()
        refuse(response, error instanceof TooLarge ? 413 : 502, error instanceof TooLarge ? 'Request body too large' : 'Basalt listener unavailable')
      })
    }, () => { refuse(response, 503, 'Basalt service key unavailable') })
  })
  server.maxConnections = 32
  return server
}
