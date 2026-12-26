import { spawn } from 'node:child_process'
import { createServer, request as forward, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'

const [port, upstreamPort, swapCommand, swapConfig] = process.argv.slice(2)
const model = 'dory2-4b-nvfp4'
const maxBody = 4 * 1024 * 1024
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '2') {
  throw new Error('Dory requires the systemd loopback and Unix sockets')
}
const swap = spawn(swapCommand, ['-config', swapConfig, '-listen', `127.0.0.1:${upstreamPort}`], {
  stdio: ['ignore', 'inherit', 'inherit'],
})
const swapReady = (async () => {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${upstreamPort}/health`, { signal: AbortSignal.timeout(500) })
      await response.body?.cancel()
      if (response.ok) return true
    } catch {
      await delay(100)
    }
  }
  console.error('Dory model supervisor did not become ready')
  process.exit(1)
})()

function reject(response: ServerResponse, status: number, message: string) {
  if (response.destroyed) return
  if (response.headersSent) {
    response.destroy()
    return
  }
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify({ error: { message } }))
}

function listener() {
  const server = createServer({ maxHeaderSize: 16384 }, async (request, response) => {
    if (!hosts.has(request.headers.host ?? '') || request.headers.origin !== undefined) {
      reject(response, 403, 'Browser and rebound requests are refused')
      return
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      reject(response, 403, 'Only Dory chat completions are available')
      return
    }
    if (Number(request.headers['content-length']) > maxBody) {
      reject(response, 413, 'Request body too large')
      return
    }

    const chunks: Buffer[] = []
    let length = 0
    let payload: Buffer
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length
        if (length > maxBody) {
          reject(response, 413, 'Request body too large')
          return
        }
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
      if (body?.model !== model || !Array.isArray(body.messages)) {
        reject(response, 400, 'Expected Dory chat messages')
        return
      }
      if (body.messages.some(({ content }) => Array.isArray(content) && content.some(part => part?.type !== 'text'))) {
        reject(response, 400, 'Dory accepts text input only')
        return
      }
      body.reasoning_effort ??= 'none'
      payload = Buffer.from(JSON.stringify(body))
    } catch {
      reject(response, 400, 'Invalid JSON request')
      return
    }

    await swapReady
    if (response.destroyed) return
    const upstream = forward({
      host: '127.0.0.1',
      port: upstreamPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
    })
    response.once('close', () => {
      if (!response.writableFinished) upstream.destroy()
    })
    upstream.once('error', () => reject(response, 502, 'Dory engine unavailable'))
    upstream.once('response', reply => {
      response.writeHead(reply.statusCode ?? 502, {
        'content-type': reply.headers['content-type'] ?? 'application/json',
      })
      void pipeline(reply, response).catch(() => upstream.destroy())
    })
    upstream.end(payload)
  })
  server.maxConnections = 32
  server.setTimeout(660000)
  return server
}

swap.once('error', (error) => { console.error(error); process.exit(1) })
swap.once('exit', () => process.exit(1))

for (const fd of [3, 4]) listener().listen({ fd })
