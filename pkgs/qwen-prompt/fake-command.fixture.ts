import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'

import { sendCannedOpenCodeReply } from './canned-open-code.fixture.ts'

const env = process.env
const [, invoked, ...argv] = process.argv
const command = basename(invoked ?? '')

function setting(name: string): string {
  const value = env[name]
  assert(value !== undefined, `Missing ${name}`)
  return value
}

function argument(name: string, args = argv): string {
  const index = args.indexOf(name)
  const value = args[index + 1]
  assert(index !== -1 && value !== undefined, `Missing argument ${name} in ${args.join(' ')}`)
  return value
}

function marker(name: string, contents = ''): void {
  writeFileSync(join(setting('FIXTURE'), name), contents)
}

function log(name: string, value: string): void {
  appendFileSync(join(setting('FIXTURE'), name), `${value}\n`)
}

function read(name: string): string {
  try {
    return readFileSync(join(setting('FIXTURE'), name), 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  }
}

async function until(predicate: () => boolean, ms = 15000): Promise<void> {
  const deadline = performance.now() + ms
  while (!predicate()) {
    assert(performance.now() < deadline, read('supervisor.log'))
    await delay(50)
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

function fakeGPU(): number {
  marker('gpu-run-called', JSON.stringify(argv))
  return 1
}

async function fakeSupervisor(): Promise<number> {
  if (env['SCENARIO'] === 'supervised' || env['SCENARIO'] === 'one-shot') marker('supervised.json', JSON.stringify(argv))
  if (env['SCENARIO'] === 'supervised') {
    if (env['SUPERVISED_HOLD']) await delay(30000)
    return 0
  }
  const event = (name: string) => log('supervisor.log', `${name} ${String(process.pid)}`)
  event('start')
  const [executable, ...args] = argv.slice(argv.indexOf('--') + 1)
  assert(executable)
  const child = spawn(executable, args, { env: { ...env, GPU_LEASE_ID: '' }, detached: true, stdio: 'inherit' })
  const pid = child.pid
  assert(pid)
  const grace = Number(argument('--kill-after'))
  let kill: NodeJS.Timeout | undefined
  const forward = (signal: NodeJS.Signals) => {
    if (alive(pid)) process.kill(-pid, signal)
    kill ??= setTimeout(() => {
      if (alive(pid)) process.kill(-pid, 'SIGKILL')
    }, grace * 1000).unref()
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, forward)
  const [code] = await once(child, 'exit')
  clearTimeout(kill)
  if (env['STUBBORN']) {
    assert(!alive(pid), 'server still exists at stop')
    log('reaped', String(pid))
  }
  event('stop')
  return typeof code === 'number' ? code : 143
}

function fakeConvert(): number {
  assert.equal(readFileSync(join(argument('--checkpoint'), 'config.json'), 'utf8'), '{}')
  assert.equal(argument('--workers'), '4')
  const out = argument('--out')
  const mode = env['PACK_MODE'] ?? 'good'
  log('pack.log', mode)
  writeFileSync(out, '')
  if (mode === 'crash') return 1
  if (mode === 'good') writeFileSync(out, 'basalt')
  return 0
}

async function body(request: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    assert(Buffer.isBuffer(chunk))
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function reply(request: IncomingMessage, response: ServerResponse, key: string): Promise<void> {
  if (request.url !== '/health' && request.headers.authorization !== `Bearer ${key}`) {
    response.writeHead(401).end()
    return
  }
  if (request.method === 'GET') {
    if (env['FAIL_HEALTH'] && request.url === '/health') {
      response.writeHead(503).end('fake backend health failure')
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok","loaded":true}')
    return
  }
  const payload = JSON.parse((await body(request)).toString('utf8'))
  if (env['SCENARIO'] === 'forwarding') {
    log('api.ndjson', JSON.stringify(payload))
    sendCannedOpenCodeReply(response, payload.messages)
    return
  }
  const text: string = payload.messages.at(-1).content.toUpperCase()
  if (text === 'BLOCK') {
    marker('blocked', 'started')
    return
  }
  if (payload.stream) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const word of text.split(' ')) {
      response.write(`data: ${  JSON.stringify({ choices: [{ delta: { content: word } }] })  }\n\n`)
    }
    response.end('data: [DONE]\n\n')
  } else {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: text } }] }))
  }
}

function serverContext(args: string[]): string {
  return argument(args.includes('--max-context') ? '--max-context' : '--ctx-size', args)
}

function fakeServer(): void {
  assert(!env['GPU_LEASE_ID'])
  if (env['STUBBORN']) process.on('SIGTERM', () => log('stubborn', 'ignored'))
  if (env['SCENARIO'] === 'one-shot') {
    marker('server.json', JSON.stringify({ argv }))
  } else {
    assert.equal(serverContext(argv), env['EXPECT_CONTEXT'])
    assert(argument('--model').endsWith(setting('EXPECT_MODEL')))
    assert.equal(argument('--alias'), env['EXPECT_DEFAULT'])
    if (argument('--model').endsWith('Ternary-Bonsai-2.5-27B-Q2_0.gguf')) {
      assert.deepEqual(argv.slice(-8), ['--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0'])
    }
  }
  log('servers', String(process.pid))
  const keyFile = argument('--api-key-file')
  assert.equal(statSync(keyFile).mode & 0o777, 0o600)
  const key = readFileSync(keyFile, 'utf8').trim()
  assert(key && !argv.some(arg => arg.includes(key)), 'session key leaked via backend argv')
  createServer((request, response) => {
    void reply(request, response, key).catch(error => {
      process.stderr.write(`${String(error)}\n`)
      response.destroy()
    })
  }).listen(Number(argument('--port')), '127.0.0.1')
}

async function resetConnections(base: string, key: string): Promise<void> {
  const url = new URL(base)
  for (let attempt = 0; attempt < 3; attempt++) {
    const socket = connect(Number(url.port), url.hostname)
    socket.write(`GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\n\r\n`)
    const [chunk] = await once(socket, 'data')
    assert(Buffer.isBuffer(chunk) && chunk.toString().startsWith('HTTP/1.1 200'))
    socket.resetAndDestroy()
  }
  await delay(500)
}

const forwarded = ['--standalone', 'project-dir', '--prompt', '-h', '--uncensored']

async function fakeInteractive(): Promise<number> {
  assert.deepEqual(argv, forwarded)
  const config = JSON.parse(setting('OPENCODE_CONFIG_CONTENT'))
  assert.deepEqual(config, JSON.parse(await readFile(setting('OPENCODE_CONFIG'), 'utf8')))
  assert.equal(env['OPENCODE_DISABLE_AUTOUPDATE'], 'true')
  const selected = setting('EXPECT_DEFAULT')
  assert.equal(config.model, `local-qwen/${selected}`)
  assert.equal(config.small_model, `local-qwen/${env['EXPECT_SMALL'] ?? 'qwen'}`)
  const provider = config.providers['local-qwen']
  const models = provider.models
  if (env['EXPECT_OUTPUT']) assert.equal(models[selected].limit.output, Number(env['EXPECT_OUTPUT']))
  if (env['EXPECT_CONTEXT'] !== 'any') assert.equal(models[selected].limit.context, Number(env['EXPECT_CONTEXT']))
  assert.deepEqual(config.enabled_providers, ['local-qwen'])
  const base: string = provider.settings.baseURL
  const key = setting('QWEN_LOCAL_API_KEY')
  const events = (kind: string) => read('supervisor.log').split('\n').filter(event => event.startsWith(`${kind} `)).length
  const call = async (path: string, payload?: unknown) => {
    const response = await fetch(base + path, {
      method: payload ? 'POST' : 'GET',
      body: payload ? JSON.stringify(payload) : null,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30000),
    })
    const text = await response.text()
    assert(response.ok, text)
    return text
  }
  const chat = (text: string, stream = true, model = selected) =>
    call('/chat/completions', { model, stream, messages: [{ role: 'user', content: text }] })

  const unauthorized = await fetch(`${base}/models`)
  assert.equal(unauthorized.status, 401)
  await unauthorized.body?.cancel()
  const found = JSON.parse(await call('/models')).data.map((model: { id: string }) => model.id)
  assert.deepEqual(found.sort(), Object.keys(models).sort())
  assert.equal(events('start'), 0, 'listing models must not load Qwen')
  switch (env['SCENARIO']) {
    case 'cycle': {
      const response = await chat('hello idle world')
      for (const word of ['reasoning', 'HELLO', 'WORLD', '[DONE]']) assert(response.includes(word), response)
      await until(() => events('stop') === 1)
      assert.equal(JSON.parse(await chat('again', false)).choices[0].message.content, 'AGAIN')
      assert.equal(events('start'), 2)
      return Number(env['EXIT_CODE'] ?? '0')
    }
    case 'reset':
      await resetConnections(base, key)
      assert((await chat('hello', false)).includes('HELLO'))
      return 0
    case 'unload':
      await chat('load')
      if (!env['SCHEDULER_FIXTURE']) await until(() => events('stop') === 1)
      await until(() => !alive(Number(read('servers').trim())))
      return 0
    case 'active':
      process.on('SIGTERM', () => undefined)
      await chat('load')
      void chat('block').catch(() => undefined)
      await until(() => read('blocked') === 'started')
      break
    default:
      await chat('hold the model')
  }
  marker('ready')
  await delay(60000)
  return 0
}

async function fakeOpenCode(): Promise<number> {
  if (argv.includes('--version')) {
    process.stdout.write(`${env['OPENCODE_VERSION'] ?? 'opencode v2.3.0'}\n`)
  } else if (argv[0] === 'serve' && env['SCENARIO'] === 'local') {
    let polls = 0
    const build = { id: 'build', mode: 'primary' }
    const custom = { id: 'custom', mode: 'primary' }
    const server = createServer((request, response) => {
      const data = request.url?.startsWith('/api/plugin')
        ? (++polls === 1 ? [] : [{ id: 'config' }])
        : request.url?.startsWith('/api/model')
          ? [
              { providerID: 'venice', id: 'qwen-3-6-plus' },
              ...(env['OPENCODE_CONFIG_CONTENT']?.includes('"local"')
                ? [{ providerID: 'local', id: 'qwen4-35b-a3b' }]
                : []),
            ]
          : (polls > 1 ? [custom, build] : [build])
      response.end(JSON.stringify({
        location: { directory: process.cwd() },
        data,
      }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    process.stdout.write(`server listening on http://127.0.0.1:${String(address.port)}\n`)
    await once(server, 'close')
  } else if (env['SCENARIO'] === 'local') {
    marker('local.capture', JSON.stringify({ argv, path: env['PATH'], config: env['OPENCODE_CONFIG'] ?? null,
      content: env['OPENCODE_CONFIG_CONTENT'] ?? null }))
    return Number(env['EXIT_CODE'] ?? '0')
  } else if (env['SCENARIO'] === 'one-shot') {
    assert.deepEqual(argv, ['run', '--standalone', '--auto', '--model', 'local-qwen/qwen', '--format', 'json'])
    const config = JSON.parse(setting('OPENCODE_CONFIG_CONTENT'))
    assert.deepEqual(config, JSON.parse(await readFile(setting('OPENCODE_CONFIG'), 'utf8')))
    assert.equal(config.model, 'local-qwen/qwen')
    const backend = JSON.parse(read('server.json'))
    const context = serverContext(backend.argv)
    assert.equal(config.providers['local-qwen'].models.qwen.limit.context, Number(context))
    marker('prompt.capture', (await body(process.stdin)).toString('utf8'))
    if (env['HARNESS_DELAY']) await delay(Number(env['HARNESS_DELAY']))
    process.stdout.write('{"type":"text","part":{"text":"response"}}\n')
    return Number(env['EXIT_CODE'] ?? '0')
  } else {
    return fakeInteractive()
  }
  return 0
}

switch (command) {
  case 'gpu-run': process.exitCode = fakeGPU(); break
  case 'qwen-supervise': process.exitCode = await fakeSupervisor(); break
  case 'basalt-convert': process.exitCode = fakeConvert(); break
  case 'opencode': process.exitCode = await fakeOpenCode(); break
  case 'basalt-server':
  case 'llama-server': fakeServer(); break
}
