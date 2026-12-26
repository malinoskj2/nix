import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createServer, request as forward, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const model = 'dory2-4b-nvfp4'
const maxBody = 4 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function prepareChatPayload(body: unknown): { payload: Buffer } | { error: string } {
  if (!isRecord(body) || body.model !== model || !Array.isArray(body.messages)) {
    return { error: 'Expected Dory chat messages' }
  }
  if (
    body.messages.some(
      (message) =>
        isRecord(message) &&
        Array.isArray(message.content) &&
        message.content.some((part) => !isRecord(part) || part.type !== 'text'),
    )
  ) {
    return { error: 'Dory accepts text input only' }
  }
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== null && typeof body.reasoning_effort !== 'string') {
    return { error: 'Invalid reasoning_effort' }
  }
  if (body.chat_template_kwargs !== undefined && !isRecord(body.chat_template_kwargs)) {
    return { error: 'Invalid chat_template_kwargs' }
  }

  const callerKwargs = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
  const effort = (typeof body.reasoning_effort === 'string' ? body.reasoning_effort : 'medium').toLowerCase()
  // Dory 2's chat template uses enable_thinking + medium_effort rather than OpenAI reasoning_effort.
  const enableThinking =
    typeof callerKwargs.enable_thinking === 'boolean' ? callerKwargs.enable_thinking : effort !== 'none'
  const mediumEffort =
    typeof callerKwargs.medium_effort === 'boolean'
      ? callerKwargs.medium_effort
      : enableThinking && (effort === 'minimal' || effort === 'low' || effort === 'medium')

  const next: Record<string, unknown> = { ...body }
  delete next.reasoning_effort
  next.chat_template_kwargs = {
    ...callerKwargs,
    enable_thinking: enableThinking,
    medium_effort: mediumEffort,
  }
  return { payload: Buffer.from(JSON.stringify(next)) }
}

function reject(response: ServerResponse, status: number, message: string) {
  if (response.destroyed) return
  if (response.headersSent) {
    response.destroy()
    return
  }
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  response.end(JSON.stringify({ error: { message } }))
}

function main() {
  const [port, upstreamPort, swapCommand, swapConfig] = process.argv.slice(2)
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
        const parsed = prepareChatPayload(JSON.parse(Buffer.concat(chunks, length).toString('utf8')))
        if ('error' in parsed) {
          reject(response, 400, parsed.error)
          return
        }
        payload = parsed.payload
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
}

function isMain(): boolean {
  return Boolean(process.argv[1]) && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
}

if (isMain()) {
  main()
}
