import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { object, parse, string } from './json.ts'
import { lockPath, logPath, milliseconds, runtimeDirectory, socketPath, type Endpoints } from './paths.ts'

// Every MCP process that has used a tool holds one connection to the shared supervisor until it exits.
// The supervisor counts those connections and stops Firecrawl and SearXNG once the last one closes.
export class Services {
  private pending: Promise<Endpoints> | undefined
  private socket: Socket | undefined
  private readonly dir: string
  private readonly env: NodeJS.ProcessEnv

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env
    this.dir = runtimeDirectory(env)
  }

  endpoints(): Promise<Endpoints> {
    this.pending ??= this.attach().catch((error: unknown) => {
      this.pending = undefined
      throw error
    })
    return this.pending
  }

  close(): void {
    this.socket?.destroy()
  }

  private launch(): void {
    const log = openSync(logPath(this.dir), 'a', 0o600)
    try {
      const flock = this.env['WEB_MCP_FLOCK'] ?? 'flock'
      const supervisor = this.env['WEB_MCP_SUPERVISOR'] ?? new URL('./supervisor.ts', import.meta.url).pathname
      // The supervisor outlives this process when other sessions still use it, so it gets its own session.
      // flock -n refuses a second supervisor while one holds the lock.
      const child = spawn(flock, ['--nonblock', '--no-fork', lockPath(this.dir), process.execPath, supervisor], {
        detached: true,
        env: { ...this.env, WEB_MCP_RUNTIME_DIR: this.dir },
        stdio: ['ignore', log, log],
      })
      child.on('error', () => { /* reported by the connection timeout */ })
      child.unref()
    } finally {
      closeSync(log)
    }
  }

  private async attach(): Promise<Endpoints> {
    const deadline = Date.now() + milliseconds(this.env['WEB_MCP_CONNECT_MS'], 90000)
    let launched = 0
    for (;;) {
      const socket = await this.connectOnce()
      if (socket) {
        const endpoints = await this.greet(socket)
        if (endpoints) return endpoints
      } else if (Date.now() - launched > 2000) {
        // A supervisor that is stopping still holds the lock, so a refused launch is retried.
        this.launch()
        launched = Date.now()
      }
      if (Date.now() > deadline) throw new Error(`the web services did not start; see ${logPath(this.dir)}`)
      await sleep(200)
    }
  }

  private connectOnce(): Promise<Socket | undefined> {
    return new Promise(resolve => {
      const socket = connect(socketPath(this.dir))
      socket.once('connect', () => resolve(socket))
      socket.once('error', () => {
        socket.destroy()
        resolve(undefined)
      })
    })
  }

  // Resolves undefined when the supervisor closed the connection first, as one that is stopping does.
  private greet(socket: Socket): Promise<Endpoints | undefined> {
    return new Promise((resolve, reject) => {
      let buffered = ''
      let settled = false
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        if (settled) return
        buffered += chunk
        const end = buffered.indexOf('\n')
        if (end < 0) return
        settled = true
        const hello = object(parse(buffered.slice(0, end)))
        const firecrawl = string(hello['firecrawl'])
        const token = string(hello['token'])
        const searxng = string(hello['searxng'])
        if (hello['ok'] !== true || !firecrawl || !token || !searxng) {
          socket.destroy()
          reject(new Error(`the web services failed to start: ${string(hello['error']) ?? 'no endpoints'}; see ${logPath(this.dir)}`))
          return
        }
        this.socket = socket
        resolve({ firecrawl, token, searxng })
      })
      socket.on('error', () => socket.destroy())
      socket.on('close', () => {
        if (this.socket === socket) {
          this.socket = undefined
          this.pending = undefined
        }
        if (!settled) {
          settled = true
          resolve(undefined)
        }
      })
    })
  }
}
