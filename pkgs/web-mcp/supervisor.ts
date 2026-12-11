import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { ftruncateSync, rmSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { milliseconds, runtimeDirectory, socketPath, type Endpoints, type Hello } from './paths.ts'

const env = process.env
const dir = runtimeDirectory(env)
const grace = milliseconds(env['WEB_MCP_GRACE_MS'], 5000)
const firstClient = milliseconds(env['WEB_MCP_FIRST_CLIENT_MS'], 30000)
const startup = milliseconds(env['WEB_MCP_STARTUP_MS'], 60000)
const killAfter = milliseconds(env['WEB_MCP_KILL_MS'], 5000)

function required(name: string): string {
  const value = env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} supervisor[${String(process.pid)}] ${message}\n`)
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  return port
}

// Firecrawl Local hands search, blocked pages and Alexandria to Firecrawl Cloud unless the cloud is off,
// and the cloud calls carry an install ID. Nothing here sets a key, and the cloud stays off.
// Scrapes stay limited to public addresses whatever the caller's environment says.
function serviceEnvironment(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const {
    FIRECRAWL_API_KEY: _key,
    FIRECRAWL_API_URL: _url,
    FIRECRAWL_CLI_CREDENTIALS: _credentials,
    FIRECRAWL_LOCAL_ALLOW_PRIVATE: _private,
    ...rest
  } = env
  return { ...rest, ...extra }
}

// SearXNG ignores the proxy variables that every other tool here follows, so it gets the proxy itself.
function outgoing(): object {
  const proxy = env['HTTPS_PROXY'] ?? env['https_proxy'] ?? env['ALL_PROXY'] ?? env['all_proxy']
  return proxy ? { outgoing: { proxies: { 'all://': [proxy] } } } : {}
}

function searxngSettings(port: number): object {
  return {
    use_default_settings: true,
    general: { debug: false, enable_metrics: false, instance_name: 'web-mcp' },
    search: { formats: ['json'], safe_search: 0, autocomplete: '' },
    server: {
      port,
      bind_address: '127.0.0.1',
      secret_key: randomBytes(32).toString('hex'),
      limiter: false,
      public_instance: false,
      image_proxy: false,
    },
    valkey: { url: false },
    ...outgoing(),
    // Google answers scrapers with nothing, and DuckDuckGo, Brave and Startpage soon ask for a CAPTCHA,
    // so they give way to Bing and Mojeek.
    engines: [
      { name: 'bing', disabled: false },
      { name: 'mojeek', disabled: false },
      { name: 'google', disabled: true },
      { name: 'duckduckgo', disabled: true },
      { name: 'brave', disabled: true },
      { name: 'startpage', disabled: true },
      // Its infobox lookups only add startup requests that Wikidata often refuses.
      { name: 'wikidata', disabled: true },
    ],
  }
}

const children: ChildProcess[] = []
let stopping = false

function start(name: string, command: string, args: string[], extra: NodeJS.ProcessEnv): ChildProcess {
  const setpriv = required('WEB_MCP_SETPRIV')
  // A supervisor killed outright still takes its services with it. setpriv execs the service, which then
  // leads its own process group, so killing the group also reaches Chromium and anything else it started.
  const child = spawn(setpriv, ['--pdeathsig', 'TERM', '--', command, ...args], {
    detached: true,
    env: serviceEnvironment(extra),
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  children.push(child)
  child.on('exit', (code, signal) => {
    if (stopping) return
    log(`${name} exited (${signal ?? String(code)})`)
    void shutdown(1)
  })
  return child
}

async function healthy(url: string, deadline: number, headers: Record<string, string> = {}): Promise<void> {
  for (;;) {
    if (stopping) throw new Error('stopping')
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(2000) })
      if (response.ok) return
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`${url} did not answer within ${String(startup)} ms`)
    await sleep(150)
  }
}

async function services(): Promise<Endpoints> {
  const firecrawlPort = await freePort()
  const searxngPort = await freePort()
  const token = randomBytes(24).toString('hex')
  const home = join(dir, 'firecrawl')
  const searxngDir = join(dir, 'searxng')
  await mkdir(home, { recursive: true, mode: 0o700 })
  await mkdir(searxngDir, { recursive: true, mode: 0o700 })
  const settings = join(searxngDir, 'settings.yml')
  // JSON is YAML, so SearXNG reads it as its settings file.
  await writeFile(settings, JSON.stringify(searxngSettings(searxngPort), null, 2), { mode: 0o600 })

  start('firecrawl-local', required('WEB_MCP_FIRECRAWL'), ['serve', '--host', '127.0.0.1', '--port', String(firecrawlPort)], {
    FIRECRAWL_CLOUD: 'off',
    FIRECRAWL_LOCAL_HOME: home,
    FIRECRAWL_LOCAL_TOKEN: token,
  })
  start('searxng', required('WEB_MCP_SEARXNG'), [], { SEARXNG_SETTINGS_PATH: settings })

  const endpoints = {
    firecrawl: `http://127.0.0.1:${String(firecrawlPort)}`,
    token,
    searxng: `http://127.0.0.1:${String(searxngPort)}`,
  }
  const deadline = Date.now() + startup
  await Promise.all([healthy(`${endpoints.firecrawl}/health`, deadline, { authorization: `Bearer ${token}` }), healthy(`${endpoints.searxng}/healthz`, deadline)])
  return endpoints
}

const clients = new Set<Socket>()
let idle: NodeJS.Timeout | undefined
let hello: Hello | undefined

function armIdle(delay: number): void {
  clearTimeout(idle)
  idle = setTimeout(() => {
    if (clients.size === 0) {
      log('no clients left')
      void shutdown(0)
    }
  }, delay)
}

const server = createServer(socket => {
  clients.add(socket)
  clearTimeout(idle)
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    clients.delete(socket)
    if (clients.size === 0) armIdle(grace)
  })
  socket.on('data', () => { /* clients only hold the connection open */ })
  if (hello) socket.write(`${JSON.stringify(hello)}\n`)
})

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch { /* the group is already empty */ }
}

async function shutdown(code: number): Promise<never> {
  if (!stopping) {
    stopping = true
    clearTimeout(idle)
    for (const client of clients) client.destroy()
    server.close()
    await rm(socketPath(dir), { force: true })
    const exited = children.map(async child => {
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    })
    for (const child of children) child.kill('SIGTERM')
    const all = Promise.all(exited)
    // Firecrawl drains running scrapes for up to a minute on SIGTERM, for clients that are already gone.
    await Promise.race([all, sleep(killAfter)])
    for (const child of children) killGroup(child)
    await all
    log('stopped')
  }
  process.exit(code)
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void shutdown(0))

// Only the lock holder writes the log from here on, so each run starts it afresh instead of growing it in RAM.
try {
  ftruncateSync(2, 0)
} catch { /* stderr is not a file */ }

// flock(1) holds this directory's lock for us, so a socket left behind belongs to a supervisor that is gone.
rmSync(socketPath(dir), { force: true })
server.listen(socketPath(dir))
await once(server, 'listening')
log(`listening on ${socketPath(dir)}`)
armIdle(firstClient)

try {
  hello = { ok: true, ...await services() }
  log(`ready: firecrawl ${hello.firecrawl}, searxng ${hello.searxng}`)
} catch (error) {
  hello = { ok: false, error: error instanceof Error ? error.message : String(error) }
  log(`failed: ${hello.error}`)
}
for (const client of clients) client.write(`${JSON.stringify(hello)}\n`)
if (!hello.ok) {
  // Clients read the failure before their connections close.
  await sleep(200)
  await shutdown(1)
}
