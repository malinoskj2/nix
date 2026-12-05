import { createServer } from 'node:net'
import { z } from 'zod'
import type { Server, Socket } from 'node:net'

import type { Caller } from './peer.ts'
import { maxRequestBytes, requestSchema } from './staging.ts'
import type { StageReply, StageRequest } from './staging.ts'
import { human } from './transfer.ts'

const gib = 1024 ** 3

export interface StageLimitsConfig {
  readonly windowMs: number
  readonly callerRequests: number
  readonly globalRequests: number
  readonly loadCooldownMs: number
  readonly budgetWindowMs: number
  readonly callerCopyBytes: number
  readonly globalCopyBytes: number
  readonly queueLimit: number
  readonly connections: number
  readonly callerConnections: number
  readonly holdMs: number
  readonly readTimeoutMs: number
}

export const defaultLimits: StageLimitsConfig = {
  windowMs: 10 * 60 * 1000,
  callerRequests: 30,
  globalRequests: 240,
  loadCooldownMs: 60 * 60 * 1000,
  budgetWindowMs: 24 * 60 * 60 * 1000,
  callerCopyBytes: 600 * gib,
  globalCopyBytes: 2048 * gib,
  queueLimit: 32,
  connections: 16,
  callerConnections: 4,
  holdMs: 6 * 60 * 60 * 1000,
  readTimeoutMs: 5000,
}

interface Charge {
  readonly at: number
  readonly bytes: number
}

const everyone = '\0all'

// Bounds what any one caller, or all of them together, can make the host do in a window.
const chargeSchema = z.object({ at: z.number(), bytes: z.number().nonnegative() })
export const limitsStateSchema = z.object({
  requests: z.record(z.string(), z.array(z.number())),
  loads: z.record(z.string(), z.number()),
  copies: z.record(z.string(), z.array(chargeSchema)),
  holds: z.record(z.string(), z.number()).default({}),
})
export type LimitsState = z.infer<typeof limitsStateSchema>

export class StageLimits {
  readonly #config: StageLimitsConfig
  readonly #requests: Map<string, number[]>
  readonly #loads: Map<string, number>
  readonly #copies: Map<string, Charge[]>
  readonly #holds: Map<string, number>

  // Restoring the state lets the service exit when idle without resetting anyone's limits.
  constructor(config: StageLimitsConfig, state?: LimitsState) {
    this.#config = config
    this.#requests = new Map(Object.entries(state?.requests ?? {}))
    this.#loads = new Map(Object.entries(state?.loads ?? {}))
    this.#copies = new Map(Object.entries(state?.copies ?? {}))
    this.#holds = new Map(Object.entries(state?.holds ?? {}))
  }

  hold(alias: string, until: number): void {
    this.#holds.set(alias, Math.max(until, this.#holds.get(alias) ?? 0))
  }

  held(now: number): string[] {
    for (const [alias, until] of this.#holds) if (until <= now) this.#holds.delete(alias)
    return [...this.#holds.keys()]
  }

  // Drops expired entries, so the saved state stays bounded by the windows' limits.
  snapshot(now: number): LimitsState {
    const { windowMs, loadCooldownMs, budgetWindowMs } = this.#config
    for (const key of this.#requests.keys()) recent(this.#requests, key, now - windowMs)
    for (const key of this.#copies.keys()) charges(this.#copies, key, now - budgetWindowMs)
    for (const [key, at] of this.#loads) if (now - at >= loadCooldownMs) this.#loads.delete(key)
    this.held(now)
    return {
      requests: Object.fromEntries(this.#requests),
      loads: Object.fromEntries(this.#loads),
      copies: Object.fromEntries(this.#copies),
      holds: Object.fromEntries(this.#holds),
    }
  }

  admitRequest(caller: string, now: number): boolean {
    const { windowMs, callerRequests, globalRequests } = this.#config
    const mine = recent(this.#requests, caller, now - windowMs)
    const all = recent(this.#requests, everyone, now - windowMs)
    if (mine.length >= callerRequests || all.length >= globalRequests) return false
    mine.push(now)
    all.push(now)
    this.#requests.set(caller, mine)
    this.#requests.set(everyone, all)
    return true
  }

  // A caller's loads of one alias count once per cooldown, so repeated requests can't inflate scores.
  countLoad(caller: string, alias: string, now: number): boolean {
    for (const [key, at] of this.#loads) if (now - at >= this.#config.loadCooldownMs) this.#loads.delete(key)
    const key = `${caller}\0${alias}`
    if (this.#loads.has(key)) return false
    this.#loads.set(key, now)
    return true
  }

  chargeCopy(caller: string, bytes: number, now: number): boolean {
    const { budgetWindowMs, callerCopyBytes, globalCopyBytes } = this.#config
    const mine = charges(this.#copies, caller, now - budgetWindowMs)
    const all = charges(this.#copies, everyone, now - budgetWindowMs)
    if (sum(mine) + bytes > callerCopyBytes || sum(all) + bytes > globalCopyBytes) return false
    mine.push({ at: now, bytes })
    all.push({ at: now, bytes })
    this.#copies.set(caller, mine)
    this.#copies.set(everyone, all)
    return true
  }
}

function recent(map: Map<string, number[]>, key: string, since: number): number[] {
  const kept = (map.get(key) ?? []).filter(at => at > since)
  if (kept.length === 0) map.delete(key)
  else map.set(key, kept)
  return kept
}

function charges(map: Map<string, Charge[]>, key: string, since: number): Charge[] {
  const kept = (map.get(key) ?? []).filter(charge => charge.at > since)
  if (kept.length === 0) map.delete(key)
  else map.set(key, kept)
  return kept
}

function sum(list: readonly Charge[]): number {
  return list.reduce((total, charge) => total + charge.bytes, 0)
}

export type StagePlan = { readonly copyBytes: number } | { readonly count: boolean; readonly refusal: string }

type Awaitable<T> = Promise<T> | T

export interface StageServiceOptions {
  readonly identify: (socket: Socket) => Awaitable<Caller>
  readonly log: (message: string) => void
  // copyBytes is 0 when the alias needs no copy, such as one already on an SSD or loaded from media only.
  readonly plan: (aliases: readonly string[]) => Awaitable<ReadonlyMap<string, StagePlan>>
  readonly recordLoads: (loads: ReadonlyMap<string, number>) => Awaitable<void>
  // keep names the aliases queued jobs wait on, which a placement must not evict.
  readonly stage: (alias: string, keep: ReadonlySet<string>) => Awaitable<void>
  readonly afterQueue?: (keep: ReadonlySet<string>) => Awaitable<void>
  readonly limits?: Partial<StageLimitsConfig>
  readonly limitsState?: LimitsState
  readonly saveLimits?: (state: LimitsState) => Awaitable<void>
  readonly now?: () => number
}

class StageQueue {
  readonly #options: StageServiceOptions
  readonly #pending = new Set<string>()
  readonly #held: (now: number) => readonly string[]
  readonly #loads = new Map<string, number>()
  #current: string | undefined
  #active = false
  #running: Promise<void> = Promise.resolve()
  #recording: Promise<void> = Promise.resolve()

  constructor(options: StageServiceOptions, held: (now: number) => readonly string[]) {
    this.#options = options
    this.#held = held
  }

  get size(): number {
    return this.#pending.size
  }

  get busy(): boolean {
    return this.#active
  }

  has(alias: string): boolean {
    return alias === this.#current || this.#pending.has(alias)
  }

  keep(now: number): ReadonlySet<string> {
    return new Set([...this.#held(now), ...this.#pending, ...(this.#current === undefined ? [] : [this.#current])])
  }

  add(alias: string): void {
    this.#pending.add(alias)
    if (this.#active) return
    this.#active = true
    this.#running = this.#drain()
  }

  // Usage waits for the cache lock, which a copy holds, so replies never wait on it.
  record(loads: ReadonlyMap<string, number>): void {
    if (loads.size === 0) return
    for (const [alias, count] of loads) this.#loads.set(alias, (this.#loads.get(alias) ?? 0) + count)
    this.#recording = this.#recording.then(async () => {
      if (this.#loads.size === 0) return
      const batch = new Map(this.#loads)
      this.#loads.clear()
      try {
        await this.#options.recordLoads(batch)
      } catch (error) {
        this.#options.log(`local-models: usage not recorded: ${message(error)}`)
      }
    })
  }

  async idle(): Promise<void> {
    await this.#running
    await this.#recording
  }

  // Clearing #active in the same tick as the last empty check means an alias added later starts a new drain.
  async #drain(): Promise<void> {
    const now = this.#options.now ?? Date.now
    try {
      while (this.#pending.size > 0) {
        for (const alias of this.#pending) {
          this.#pending.delete(alias)
          this.#current = alias
          try {
            await this.#options.stage(alias, this.keep(now()))
          } catch (error) {
            this.#options.log(message(error))
          }
          this.#current = undefined
        }
        try {
          await this.#options.afterQueue?.(this.keep(now()))
        } catch (error) {
          this.#options.log(`local-models: ${message(error)}`)
        }
      }
    } finally {
      this.#active = false
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readRequest(socket: Socket, timeoutMs: number): Promise<{ request: StageRequest } | { problem: string }> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let bytes = 0
    const timer = setTimeout(() => { finish({ problem: 'no complete request in time' }) }, timeoutMs)
    function finish(result: { request: StageRequest } | { problem: string }): void {
      socket.removeAllListeners('data')
      socket.pause()
      clearTimeout(timer)
      resolve(result)
    }
    socket.on('data', (data: Buffer) => {
      const end = data.indexOf(0x0a)
      const take = end === -1 ? data : data.subarray(0, end)
      bytes += take.length
      if (bytes > maxRequestBytes) {
        finish({ problem: `request larger than ${human(maxRequestBytes)}` })
        return
      }
      chunks.push(take)
      if (end === -1) return
      try {
        const parsed = requestSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        finish(parsed.success ? { request: parsed.data } : { problem: 'not a stage request' })
      } catch {
        finish({ problem: 'request is not JSON' })
      }
    })
    socket.once('end', () => { finish({ problem: 'connection closed before a complete request' }) })
    socket.once('error', () => { finish({ problem: 'connection failed' }) })
  })
}

function reply(socket: Socket, body: StageReply | { error: string }): void {
  socket.end(`${JSON.stringify(body)}\n`)
}

export interface StageService {
  readonly server: Server
  readonly idle: () => Promise<void>
  // Time of the last connection, or undefined while a connection is open or copies remain.
  readonly quietSince: () => number | undefined
}

// Copies run one at a time in arrival order while requests are answered immediately.
export function stageService(options: StageServiceOptions): StageService {
  const limits = { ...defaultLimits, ...options.limits }
  const quota = new StageLimits(limits, options.limitsState)
  const queue = new StageQueue(options, at => quota.held(at))
  const now = options.now ?? Date.now
  const { log } = options

  const open = new Map<string, number>()
  let connections = 0
  let lastConnection = now()
  let saving: Promise<void> = Promise.resolve()

  function saveLimits(): void {
    const { saveLimits: save } = options
    if (save === undefined) return
    const state = quota.snapshot(now())
    saving = saving.then(async () => {
      try {
        await save(state)
      } catch (error) {
        log(`local-models: stage limits not saved: ${message(error)}`)
      }
    })
  }

  async function handle(socket: Socket): Promise<void> {
    socket.on('error', () => undefined)
    const caller = await options.identify(socket)
    const count = open.get(caller.key) ?? 0
    if (count >= limits.callerConnections) {
      reply(socket, { error: 'too many open stage connections' })
      return
    }
    open.set(caller.key, count + 1)
    try {
      await answer(socket, caller)
    } finally {
      const left = (open.get(caller.key) ?? 1) - 1
      if (left > 0) open.set(caller.key, left)
      else open.delete(caller.key)
    }
  }

  async function answer(socket: Socket, caller: Caller): Promise<void> {
    const read = await readRequest(socket, limits.readTimeoutMs)
    if ('problem' in read) {
      log(`local-models: refused a stage request from ${caller.label}: ${read.problem}`)
      reply(socket, { error: read.problem })
      return
    }
    const at = now()
    if (!quota.admitRequest(caller.key, at)) {
      reply(socket, { error: 'too many stage requests; try again later' })
      return
    }
    try {
      await serveRequest(socket, caller, read.request, at)
    } finally {
      saveLimits()
    }
  }

  async function serveRequest(socket: Socket, caller: Caller, request: StageRequest, at: number): Promise<void> {
    const { kind, aliases } = request
    const wanted = [...new Set(aliases)]
    const plans = await options.plan(wanted)
    const result: { accepted: string[]; refused: Record<string, string> } = { accepted: [], refused: {} }
    const loads = new Map<string, number>()
    for (const alias of wanted) {
      const plan = plans.get(alias) ?? { count: false, refusal: 'not in the catalog' }
      const countable = 'copyBytes' in plan || plan.count
      if (kind === 'load' && countable && quota.countLoad(caller.key, alias, at)) loads.set(alias, 1)
      if ('refusal' in plan) {
        result.refused[alias] = plan.refusal
        continue
      }
      if (kind === 'queued') quota.hold(alias, at + limits.holdMs)
      const refusal = place(alias, plan.copyBytes, caller, at)
      if (refusal === undefined) result.accepted.push(alias)
      else result.refused[alias] = refusal
    }
    queue.record(loads)
    const refusals = Object.entries(result.refused).map(([alias, why]) => `${alias} (${why})`)
    const refused = refusals.length > 0 ? `; refused ${refusals.join(', ')}` : ''
    log(`local-models: ${kind} request from ${caller.label}: ${result.accepted.join(', ') || 'nothing'} accepted${refused}`)
    reply(socket, result)
  }

  function place(alias: string, copyBytes: number, caller: Caller, at: number): string | undefined {
    if (copyBytes === 0 || queue.has(alias)) return undefined
    if (queue.size >= limits.queueLimit) return 'the copy queue is full'
    if (!quota.chargeCopy(caller.key, copyBytes, at)) return 'over the copy budget for today'
    queue.add(alias)
    return undefined
  }

  const server = createServer({ allowHalfOpen: true, pauseOnConnect: false }, socket => {
    connections += 1
    lastConnection = now()
    handle(socket).catch((error: unknown) => {
      log(`local-models: stage request failed: ${message(error)}`)
      socket.destroy()
    }).finally(() => {
      connections -= 1
      lastConnection = now()
    })
  })
  server.maxConnections = limits.connections
  server.on('error', error => { log(`local-models: stage service: ${error.message}`) })
  return {
    server,
    idle: async () => {
      await queue.idle()
      await saving
    },
    quietSince: () => (connections > 0 || queue.busy ? undefined : lastConnection),
  }
}
