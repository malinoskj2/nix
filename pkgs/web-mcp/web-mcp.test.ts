import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { array, number, object, parse, string, type Json } from './json.ts'

const here = import.meta.dirname
const timeout = 60000

interface Fixture {
  dir: string
  events: string
  env: NodeJS.ProcessEnv
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'web-mcp-'))
  const events = join(dir, 'events')
  writeFileSync(events, '')
  const fake = (kind: string): string => {
    const path = join(dir, kind)
    writeFileSync(path, `#!/bin/sh\nexec ${process.execPath} ${join(here, 'fake-service.fixture.ts')} ${kind} "$@"\n`)
    chmodSync(path, 0o755)
    return path
  }
  return {
    dir,
    events,
    env: {
      ...process.env,
      WEB_MCP_RUNTIME_DIR: join(dir, 'run'),
      WEB_MCP_FIRECRAWL: fake('firecrawl'),
      WEB_MCP_SEARXNG: fake('searxng'),
      WEB_MCP_GRACE_MS: '300',
      FIRECRAWL_API_KEY: 'must-not-reach-firecrawl',
      FAKE_EVENTS: events,
    },
  }
}

const clients = new Set<ChildProcessWithoutNullStreams>()
after(() => {
  for (const child of clients) child.kill('SIGKILL')
})

interface Reply {
  result: Json
  error: Json
}

class Client {
  readonly child: ChildProcessWithoutNullStreams
  private next = 1
  private readonly waiting = new Map<number, (message: Reply) => void>()

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [join(here, 'mcp.ts')], { env })
    clients.add(this.child)
    this.child.once('exit', () => clients.delete(this.child))
    this.child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))
    createInterface({ input: this.child.stdout }).on('line', line => {
      const message = object(parse(line))
      this.waiting.get(number(message['id']) ?? -1)?.({ result: object(message['result']), error: object(message['error']) })
    })
    this.child.once('exit', code => {
      for (const resolve of this.waiting.values()) resolve({ result: {}, error: { code: -1, message: `exited with ${String(code)}` } })
    })
  }

  request(method: string, params: object = {}): Promise<Reply> {
    const id = this.next++
    const reply = new Promise<Reply>(resolve => {
      this.waiting.set(id, resolve)
    })
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return reply
  }

  async tool(name: string, args: object): Promise<{ text: string; isError: boolean }> {
    const { result } = await this.request('tools/call', { name, arguments: args })
    return { text: string(object(array(result['content'])[0])['text']) ?? '', isError: result['isError'] === true }
  }

  async end(): Promise<void> {
    const exited = once(this.child, 'exit')
    this.child.stdin.end()
    await exited
  }
}

function events(f: Fixture): string[] {
  return readFileSync(f.events, 'utf8').split('\n').filter(Boolean)
}

async function until(check: () => boolean, what: string, limit = 15000): Promise<void> {
  const deadline = Date.now() + limit
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

const count = (f: Fixture, pattern: string): number => events(f).filter(line => line.startsWith(pattern)).length

const pids = (f: Fixture, pattern: string): number[] =>
  events(f).filter(line => line.startsWith(pattern)).map(line => Number(line.split(' ')[2]))

// A zombie left for a sandbox's init to reap counts as gone.
function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

test('lists the tools without starting anything', { timeout }, async () => {
  const f = fixture()
  const client = new Client(f.env)
  const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(init.result['protocolVersion'], '2025-06-18')
  assert.match(string(init.result['instructions']) ?? '', /current/)
  const { result } = await client.request('tools/list')
  assert.deepEqual(array(result['tools']).map(tool => object(tool)['name']), ['search', 'scrape'])
  await client.end()
  await sleep(500)
  assert.deepEqual(events(f), [])
})

test('sessions share one instance, which stops after the last one exits', { timeout }, async () => {
  const f = fixture()
  const first = new Client(f.env)
  const second = new Client(f.env)
  const [a, b] = await Promise.all([
    first.tool('search', { query: 'nixos' }),
    second.tool('scrape', { url: 'https://example.org/page', max_characters: 1000 }),
  ])
  assert.equal(a.isError, false, a.text)
  assert.match(a.text, /1\. Result A\n {3}https:\/\/example\.org\/a/)
  assert.doesNotMatch(a.text, /Duplicate/)
  assert.match(a.text, /2026-12-01 · mojeek/)
  assert.equal(b.isError, false, b.text)
  assert.match(b.text, /^# Fake page\nSource: https:\/\/example\.org\/page/)
  assert.match(b.text, /call scrape again with start=1000/)
  assert.equal(count(f, 'firecrawl start'), 1)
  assert.equal(count(f, 'searxng start'), 1)

  await first.end()
  await sleep(800)
  assert.equal(count(f, 'firecrawl stop'), 0, 'a remaining session keeps the services')
  assert.equal((await second.tool('search', { query: 'again' })).isError, false)

  second.child.kill('SIGKILL')
  await until(() => count(f, 'firecrawl stop') === 1 && count(f, 'searxng stop') === 1, 'the services to stop')
  await until(() => !existsSync(join(f.env['WEB_MCP_RUNTIME_DIR'] ?? '', 'control.sock')), 'the socket to go')

  const third = new Client(f.env)
  assert.equal((await third.tool('search', { query: 'restart' })).isError, false)
  assert.equal(count(f, 'firecrawl start'), 2)
  await third.end()
  await until(() => count(f, 'firecrawl stop') === 2, 'the restarted services to stop')
  await until(() => pids(f, 'firecrawl helper').concat(pids(f, 'searxng helper')).every(pid => !alive(pid)), 'the helpers to go')
})

test('a service that ignores SIGTERM is killed with everything it started', { timeout }, async () => {
  const f = fixture()
  const env = { ...f.env, FAKE_IGNORE_TERM: 'firecrawl', WEB_MCP_KILL_MS: '500' }
  const client = new Client(env)
  assert.equal((await client.tool('search', { query: 'stubborn' })).isError, false)
  const [service] = pids(f, 'firecrawl start')
  const [helper] = pids(f, 'firecrawl helper')
  assert.ok(service !== undefined && helper !== undefined && alive(service) && alive(helper))
  await client.end()
  await until(() => !alive(service) && !alive(helper), 'the service and its helper to be killed')
  assert.equal(count(f, 'firecrawl stop'), 0)
})

test('reports bad arguments as tool errors', { timeout }, async () => {
  const f = fixture()
  const client = new Client(f.env)
  const result = await client.tool('scrape', { url: 'file:///etc/passwd' })
  assert.equal(result.isError, true)
  assert.match(result.text, /http or https/)
  const unknown = await client.request('tools/call', { name: 'nope', arguments: {} })
  assert.equal(unknown.error['code'], -32602)
  await client.end()
  await until(() => count(f, 'firecrawl stop') === count(f, 'firecrawl start'), 'the services to stop')
})
