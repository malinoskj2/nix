import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createBridge } from './bridge.ts'
import { serviceKey } from './key.ts'
import { ALIASES } from './profile.ts'
import { markerProof } from './opencode-proof.ts'

async function freePort(): Promise<number> {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port')
  return address.port
}

interface Seen { readonly method: string; readonly path: string; readonly headers: IncomingHttpHeaders; readonly body: string }

interface Rig {
  readonly key: string
  readonly port: number
  readonly seen: Seen[]
  readonly hostRuntime: string
  readonly sandboxRuntime: string
  readonly directory: string
  respond: (seen: Seen, response: import('node:http').ServerResponse) => void
}

// The host side runs the bridge on a Unix socket in front of a fake llama-swap; the sandbox side is
// the entrypoint's socat, listening on the container's loopback and forwarding to that socket.
async function rig(t: TestContext): Promise<Rig> {
  const directory = await mkdtemp(join(tmpdir(), 'a3b-bridge-'))
  const hostRuntime = join(directory, 'host-run')
  const sandboxRuntime = join(directory, 'sandbox-run')
  await mkdir(hostRuntime, { mode: 0o700 })
  await mkdir(sandboxRuntime, { mode: 0o700 })
  const key = await serviceKey(hostRuntime, true)
  const seen: Seen[] = []
  const state: Rig = {
    key, port: await freePort(), seen, hostRuntime, sandboxRuntime, directory,
    respond: (_, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"object":"list","data":[]}') },
  }
  const upstream = createServer((incoming, response) => {
    let body = ''
    incoming.setEncoding('utf8')
    incoming.on('data', (chunk: string) => { body += chunk })
    incoming.once('end', () => {
      const entry = { method: incoming.method ?? '', path: incoming.url ?? '', headers: incoming.headers, body }
      seen.push(entry)
      if (incoming.headers.authorization !== `Bearer ${key}`) { response.writeHead(401); response.end(); return }
      state.respond(entry, response)
    })
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert(address && typeof address !== 'string')
  const bridgeDirectory = join(directory, 'basalt-a3b-bridge')
  await mkdir(bridgeDirectory, { mode: 0o700 })
  const socket = join(bridgeDirectory, 'http.sock')
  const bridge = createBridge({ runtime: hostRuntime, upstreamPort: address.port, clientPort: state.port })
  bridge.listen(socket)
  await once(bridge, 'listening')
  const forwarder = spawn('socat', [`TCP-LISTEN:${String(state.port)},bind=127.0.0.1,fork,reuseaddr`, `UNIX-CONNECT:${socket}`], { stdio: 'ignore' })
  const exited = once(forwarder, 'exit')
  t.after(async () => {
    forwarder.kill('SIGTERM')
    await exited
    bridge.closeAllConnections()
    bridge.close()
    upstream.closeAllConnections()
    upstream.close()
    await rm(directory, { recursive: true, force: true })
  })
  for (let attempt = 0; ; attempt++) {
    try {
      await call(state.port, { method: 'GET', path: '/v1/models' })
      break
    } catch (error) {
      if (attempt > 50) throw error
      await delay(100)
    }
  }
  seen.length = 0
  return state
}

async function call(port: number, options: { method: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  const outgoing = request({ host: '127.0.0.1', port, method: options.method, path: options.path, headers: options.headers })
  outgoing.end(options.body)
  const [response] = await once(outgoing, 'response') as [import('node:http').IncomingMessage]
  let body = ''
  response.setEncoding('utf8')
  for await (const chunk of response) body += chunk as string
  return { status: response.statusCode ?? 0, body }
}

test('a sandbox OpenCode without the host key completes a tool turn through socat and the bridge', { timeout: 40000 }, async t => {
  const state = await rig(t)
  const workspace = await mkdtemp(join(state.directory, 'workspace-'))
  const marker = randomBytes(12).toString('hex')
  const file = join(workspace, 'marker.txt')
  await writeFile(file, marker)
  state.respond = (entry, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const choice = /"role"\s*:\s*"tool"/u.test(entry.body)
      ? { delta: { role: 'assistant', content: marker }, finish_reason: 'stop' }
      : { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture_call', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: file }) } }] }, finish_reason: 'tool_calls' }
    response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, ...choice }] })}\n\n`)
    response.end('data: [DONE]\n\n')
  }
  const provider = (await readFile(new URL('./opencode.json', import.meta.url), 'utf8'))
    .replace('127.0.0.1:8742', `127.0.0.1:${String(state.port)}`)
  await markerProof({
    directory: workspace, provider, alias: ALIASES[1], markerPath: file, marker,
    env: { ...process.env, XDG_RUNTIME_DIR: state.sandboxRuntime }, signal: AbortSignal.timeout(30000), artifact: join(workspace, 'events'),
  })
  assert(state.seen.length >= 2)
  for (const entry of state.seen) {
    assert.equal(entry.method, 'POST')
    assert.equal(entry.path, '/v1/chat/completions')
    assert.equal(entry.headers.authorization, `Bearer ${state.key}`)
  }
})

test('the bridge replaces client credentials and never returns the key', { timeout: 20000 }, async t => {
  const state = await rig(t)
  state.respond = (entry, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ echoed: entry.headers })) }
  const result = await call(state.port, {
    method: 'POST', path: '/v1/chat/completions?debug=1',
    headers: { host: `127.0.0.1:${String(state.port)}`, authorization: 'Bearer sandbox', cookie: 'a=b', 'x-api-key': 'k', 'content-type': 'application/json' },
    body: '{"model":"qwen4-35b-a3b-uncensored","messages":[]}',
  })
  assert.equal(result.status, 200)
  const [entry] = state.seen
  assert(entry)
  assert.equal(entry.path, '/v1/chat/completions')
  assert.equal(entry.headers.authorization, `Bearer ${state.key}`)
  assert.equal(entry.headers.cookie, undefined)
  assert.equal(entry.headers['x-api-key'], undefined)
  assert.equal(entry.body, '{"model":"qwen4-35b-a3b-uncensored","messages":[]}')
})

test('the bridge refuses control routes, browsers, rebound hosts and oversized bodies', { timeout: 20000 }, async t => {
  const state = await rig(t)
  const host = `127.0.0.1:${String(state.port)}`
  for (const [method, path] of [['GET', '/unload'], ['POST', '/unload'], ['GET', '/running'], ['GET', '/logs/stream'],
    ['POST', '/upstream/qwen4-35b-a3b-uncensored/v1/chat/completions'], ['GET', '/v1/chat/completions'], ['POST', '/v1/models'],
    ['GET', '/'], ['GET', '/ui'], ['POST', '/v1/../unload'], ['POST', '/v1/chat/completions/../../unload'], ['POST', '/v1/embeddings']] as const) {
    assert.equal((await call(state.port, { method, path, headers: { host } })).status, 403, `${method} ${path}`)
  }
  for (const headers of [{ host, origin: `http://${host}` }, { host: `attacker.example:${String(state.port)}` }, { host: 'localhost:9' }]) {
    assert.equal((await call(state.port, { method: 'POST', path: '/v1/chat/completions', headers, body: '{}' })).status, 403)
  }
  assert.equal((await call(state.port, { method: 'POST', path: '/v1/chat/completions', headers: { host, 'content-length': String(256 * 1024 * 1024) } })).status, 413)
  assert.deepEqual(state.seen, [])
  assert.equal((await call(state.port, { method: 'GET', path: '/v1/models', headers: { host: `localhost:${String(state.port)}` } })).status, 200)
})

test('the bridge fails closed without a valid host key or listener', { timeout: 20000 }, async t => {
  const state = await rig(t)
  const host = `127.0.0.1:${String(state.port)}`
  await rm(join(state.hostRuntime, 'basalt-a3b', 'key'))
  const missing = await call(state.port, { method: 'GET', path: '/v1/models', headers: { host } })
  assert.equal(missing.status, 503)
  assert.deepEqual(state.seen, [])

  const directory = await mkdtemp(join(tmpdir(), 'a3b-bridge-down-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await serviceKey(directory, true)
  const bridge = createBridge({ runtime: directory, upstreamPort: await freePort(), clientPort: 8742 })
  const socket = join(directory, 'http.sock')
  bridge.listen(socket)
  await once(bridge, 'listening')
  t.after(() => { bridge.close() })
  const outgoing = request({ socketPath: socket, method: 'GET', path: '/v1/models', headers: { host: '127.0.0.1:8742' } })
  outgoing.end()
  const [response] = await once(outgoing, 'response') as [import('node:http').IncomingMessage]
  response.resume()
  assert.equal(response.statusCode, 502)
})
