import { request as upstreamRequest, createServer, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from 'node:http'
import { serviceKey } from './key.ts'

export const LISTEN_PORT = 8742
export const MAX_BODY_BYTES = 128 * 1024 * 1024
const ROUTES = new Map([
  ['/v1/chat/completions', 'POST'],
  ['/v1/completions', 'POST'],
  ['/v1/models', 'GET'],
])
const FORWARDED = ['accept', 'content-type', 'content-length', 'user-agent'] as const
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'trailer', 'te'])

export interface BridgeOptions {
  readonly runtime: string | undefined
  readonly upstreamPort?: number
  readonly clientPort?: number
}

function refuse(response: import('node:http').ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify({ error: { message } }))
}

function requestHeaders(incoming: IncomingHttpHeaders, key: string, port: number): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { host: `127.0.0.1:${String(port)}`, authorization: `Bearer ${key}` }
  for (const name of FORWARDED) {
    const value = incoming[name]
    if (value !== undefined) headers[name] = value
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
    const declared = Number(request.headers['content-length'] ?? 0)
    if (!Number.isSafeInteger(declared) || declared > MAX_BODY_BYTES) { refuse(response, 413, 'Request body too large'); return }
    serviceKey(options.runtime).then(key => {
      const upstream = upstreamRequest({
        host: '127.0.0.1', port: upstreamPort, method: request.method, path,
        headers: requestHeaders(request.headers, key, upstreamPort),
      }, reply => {
        const headers: OutgoingHttpHeaders = {}
        for (const [name, value] of Object.entries(reply.headers)) {
          if (!HOP_BY_HOP.has(name) && value !== undefined) headers[name] = value
        }
        response.writeHead(reply.statusCode ?? 502, headers)
        reply.pipe(response)
      })
      let overflow = false
      upstream.once('error', () => {
        if (overflow) return
        if (response.headersSent) response.destroy()
        else refuse(response, 502, 'Basalt listener unavailable')
      })
      response.once('close', () => { if (!response.writableFinished) upstream.destroy() })
      let received = 0
      request.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > MAX_BODY_BYTES && !overflow) {
          overflow = true
          request.unpipe(upstream)
          upstream.destroy()
          if (response.headersSent) response.destroy()
          else refuse(response, 413, 'Request body too large')
        }
      })
      request.pipe(upstream)
    }, () => { refuse(response, 503, 'Basalt service key unavailable') })
  })
  server.maxConnections = 32
  return server
}
