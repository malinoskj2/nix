import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createBridge } from './bridge.ts'
import { serviceKey } from './key.ts'
import { ALIASES, proxyConfig } from './profile.ts'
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

const SESSION_HEADERS = ['x-opencode-session-id', 'x-opencode-session', 'x-session-id', 'x-session-affinity'] as const

interface Seen { readonly method: string; readonly path: string; readonly headers: IncomingHttpHeaders; readonly body: string }

interface Rig {
  readonly key: string
  readonly port: number
  readonly seen: Seen[]
  readonly hostRuntime: string
  readonly sandboxRuntime: string
  readonly directory: string
  respond: (seen: Seen, response: ServerResponse) => void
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
  const [response] = await once(outgoing, 'response') as [IncomingMessage]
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
    for (const name of SESSION_HEADERS) assert.match(String(entry.headers[name]), /^ses_[A-Za-z0-9]+$/u, name)
  }
  assert.equal(new Set(state.seen.map(entry => entry.headers['x-opencode-session-id'])).size, 1)
})

test('the bridge forwards only well-formed OpenCode session names, and no credential beside them', { timeout: 20000 }, async t => {
  const state = await rig(t)
  const host = `127.0.0.1:${String(state.port)}`
  const send = async (headers: Record<string, string>): Promise<IncomingHttpHeaders> => {
    state.seen.length = 0
    assert.equal((await call(state.port, { method: 'POST', path: '/v1/chat/completions', headers: { host, ...headers }, body: '{}' })).status, 200)
    const [entry] = state.seen
    assert(entry)
    return entry.headers
  }
  const names = Object.fromEntries(SESSION_HEADERS.map((name, index) => [name, `ses_Session-${String(index)}`]))
  const secret = randomBytes(12).toString('hex')
  const dropped = ['cookie', 'proxy-authorization', 'x-api-key', 'x-opencode-ticket', 'x-opencode-org-id', 'x-opencode-project',
    'x-parent-session-id', 'x-opencode-parent-session-id', 'x-session-conversations', 'x-session-token', 'x-forwarded-for']
  const forwarded = await send({ ...names, authorization: `Bearer ${secret}`, ...Object.fromEntries(dropped.map(name => [name, secret])) })
  for (const [name, value] of Object.entries(names)) assert.equal(forwarded[name], value)
  for (const name of dropped) assert.equal(forwarded[name], undefined, name)
  assert.equal(forwarded.authorization, `Bearer ${state.key}`)
  assert(!JSON.stringify(forwarded).includes(secret))

  const longest = 's'.repeat(128)
  assert.equal((await send({ 'x-opencode-session-id': longest }))['x-opencode-session-id'], longest)
  for (const value of ['', `${longest}s`, 'ses_a b', 'ses_a,ses_b', 'ses_a;b', 'ses_a/../b', `Bearer ${secret}`, 'ses_\u00e9']) {
    for (const name of SESSION_HEADERS) assert.equal((await send({ [name]: value }))[name], undefined, `${name}: ${value}`)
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
  const [response] = await once(outgoing, 'response') as [IncomingMessage]
  response.resume()
  assert.equal(response.statusCode, 502)
})

test('one OpenCode provider works on the host with its key and in a sandbox without it, through the real llama-swap', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'a3b-both-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const hostRuntime = join(directory, 'host-run')
  const sandboxRuntime = join(directory, 'sandbox-run')
  const workspace = join(directory, 'workspace')
  for (const path of [hostRuntime, sandboxRuntime, workspace]) await mkdir(path, { mode: 0o700 })
  const key = await serviceKey(hostRuntime, true)
  const marker = randomBytes(12).toString('hex')
  const file = join(workspace, 'marker.txt')
  await writeFile(file, marker)
  const log = join(directory, 'engine.log')
  await writeFile(log, '')
  const listenerPort = await freePort()
  const config = join(directory, 'proxy.json')
  await writeFile(config, JSON.stringify(proxyConfig(
    [process.execPath, fileURLToPath(new URL('./opencode-engine.fixture.ts', import.meta.url)), log, file, marker], key, 30)))
  const proxy = spawn('llama-swap', ['-config', config, '-listen', `127.0.0.1:${String(listenerPort)}`], { stdio: 'ignore' })
  const proxyExit = once(proxy, 'exit')
  t.after(async () => { proxy.kill('SIGTERM'); await proxyExit })

  const sandboxPort = await freePort()
  const socket = join(directory, 'http.sock')
  const bridge = createBridge({ runtime: hostRuntime, upstreamPort: listenerPort, clientPort: sandboxPort })
  bridge.listen(socket)
  await once(bridge, 'listening')
  t.after(() => { bridge.closeAllConnections(); bridge.close() })
  const forwarder = spawn('socat', [`TCP-LISTEN:${String(sandboxPort)},bind=127.0.0.1,fork,reuseaddr`, `UNIX-CONNECT:${socket}`], { stdio: 'ignore' })
  const forwarderExit = once(forwarder, 'exit')
  t.after(async () => { forwarder.kill('SIGTERM'); await forwarderExit })

  for (const port of [listenerPort, sandboxPort]) {
    for (let attempt = 0; ; attempt++) {
      try {
        await call(port, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${key}` } })
        break
      } catch (error) {
        if (attempt > 100) throw error
        await delay(100)
      }
    }
  }
  assert.equal((await call(listenerPort, { method: 'GET', path: '/v1/models' })).status, 401)

  const template = await readFile(new URL('./opencode.json', import.meta.url), 'utf8')
  const paths = [
    { name: 'host', port: listenerPort, runtime: hostRuntime },
    { name: 'sandbox', port: sandboxPort, runtime: sandboxRuntime },
  ]
  for (const [index, path] of paths.entries()) {
    const alias = ALIASES[index % ALIASES.length] ?? ALIASES[0]
    await markerProof({
      directory: workspace, provider: template.replace('127.0.0.1:8742', `127.0.0.1:${String(path.port)}`), alias, markerPath: file, marker,
      env: { ...process.env, XDG_RUNTIME_DIR: path.runtime }, signal: AbortSignal.timeout(40000), artifact: join(directory, `${path.name}-events`),
    })
  }
  const requests = (await readFile(log, 'utf8')).trim().split('\n')
  assert(requests.some(line => line.startsWith(`${ALIASES[0]} POST /v1/chat/completions`)), 'host path reached the engine')
  assert(requests.some(line => line.startsWith(`${ALIASES[1]} POST /v1/chat/completions`)), 'sandbox path reached the engine')
  await assert.rejects(access(join(sandboxRuntime, 'basalt-a3b')), { code: 'ENOENT' })
})

async function settles(stream: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    stream.once('end', () => { resolve('end') })
    stream.once('error', () => { resolve('error') })
    stream.once('close', () => { resolve(stream.complete ? 'end' : 'aborted') })
  })
}

test('an upstream that dies mid-stream ends the client promptly and the next request succeeds', { timeout: 20000 }, async t => {
  const state = await rig(t)
  state.respond = (_, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"partial":true}\n\n', () => { setTimeout(() => response.socket?.destroy(), 50) })
  }
  const outgoing = request({ host: '127.0.0.1', port: state.port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } })
  outgoing.on('error', () => {})
  outgoing.end('{}')
  const [response] = await once(outgoing, 'response') as [IncomingMessage]
  assert.equal(response.statusCode, 200)
  response.resume()
  const started = performance.now()
  const outcome = await Promise.race([settles(response), delay(5000, 'hung')])
  assert.notEqual(outcome, 'hung')
  assert.notEqual(outcome, 'end', 'a truncated stream must not look complete')
  assert(performance.now() - started < 5000)

  state.respond = (_, reply) => { reply.writeHead(200, { 'content-type': 'application/json' }); reply.end('{"ok":true}') }
  const next = await call(state.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(next.status, 200)
  assert.equal(next.body, '{"ok":true}')
})

test('a client that leaves mid-stream stops the upstream request', { timeout: 20000 }, async t => {
  const state = await rig(t)
  let upstreamClosed: () => void = () => {}
  const closed = new Promise<void>(resolve => { upstreamClosed = resolve })
  state.respond = (_, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"partial":true}\n\n')
    response.once('close', () => { upstreamClosed() })
  }
  const outgoing = request({ host: '127.0.0.1', port: state.port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } })
  outgoing.on('error', () => {})
  outgoing.end('{}')
  const [response] = await once(outgoing, 'response') as [IncomingMessage]
  await once(response, 'data')
  outgoing.destroy()
  assert.notEqual(await Promise.race([closed.then(() => 'closed'), delay(5000, 'hung')]), 'hung')
})
