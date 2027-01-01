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
  // Every connection counts, whether or not it sends a valid request.
  readonly callerRequests: number
  readonly globalRequests: number
  readonly loadCooldownMs: number
  // A load reported by anything but the host counts this much, so pings alone move scores slowly.
  readonly remoteLoadWeight: number
  readonly budgetWindowMs: number
  readonly callerCopyBytes: number
  readonly globalCopyBytes: number
  readonly queueLimit: number
  readonly connections: number
  readonly callerConnections: number
  readonly holdMs: number
  readonly callerHolds: number
  readonly readTimeoutMs: number
  readonly answerTimeoutMs: number
  readonly refusalLogMs: number
}

export const defaultLimits: StageLimitsConfig = {
  windowMs: 10 * 60 * 1000,
  callerRequests: 30,
  globalRequests: 240,
  loadCooldownMs: 60 * 60 * 1000,
  remoteLoadWeight: 0.5,
  budgetWindowMs: 24 * 60 * 60 * 1000,
  callerCopyBytes: 600 * gib,
  globalCopyBytes: 2048 * gib,
  queueLimit: 32,
  connections: 16,
  callerConnections: 4,
  holdMs: 6 * 60 * 60 * 1000,
  callerHolds: 16,
  readTimeoutMs: 5000,
  answerTimeoutMs: 30_000,
  refusalLogMs: 60_000,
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
  callerHolds: z.record(z.string(), z.record(z.string(), z.number())).default({}),
})
export type LimitsState = z.infer<typeof limitsStateSchema>

export class StageLimits {
  readonly #config: StageLimitsConfig
  readonly #requests: Map<string, number[]>
  readonly #loads: Map<string, number>
  readonly #copies: Map<string, Charge[]>
  readonly #holds: Map<string, Map<string, number>>

  // Restoring the state lets the service exit when idle without resetting anyone's limits.
  constructor(config: StageLimitsConfig, state?: LimitsState) {
    this.#config = config
    this.#requests = new Map(Object.entries(state?.requests ?? {}))
    this.#loads = new Map(Object.entries(state?.loads ?? {}))
    this.#copies = new Map(Object.entries(state?.copies ?? {}))
    this.#holds = new Map(Object.entries(state?.callerHolds ?? {}).map(([caller, holds]) => [caller, new Map(Object.entries(holds))]))
  }

  #activeHolds(caller: string, now: number): Map<string, number> {
    const holds = this.#holds.get(caller) ?? new Map<string, number>()
    for (const [alias, until] of holds) if (until <= now) holds.delete(alias)
    if (holds.size === 0) this.#holds.delete(caller)
    return holds
  }

  // One caller can only keep so many models from eviction at once.
  canHold(caller: string, alias: string, now: number): boolean {
    const holds = this.#activeHolds(caller, now)
    return holds.has(alias) || holds.size < this.#config.callerHolds
  }

  recordHold(caller: string, alias: string, until: number, now: number): void {
    const holds = this.#activeHolds(caller, now)
    holds.set(alias, Math.max(until, holds.get(alias) ?? 0))
    this.#holds.set(caller, holds)
  }

  // Drops expired entries, so the saved state stays bounded by the windows' limits.
  snapshot(now: number): LimitsState {
    const { windowMs, loadCooldownMs, budgetWindowMs } = this.#config
    for (const key of this.#requests.keys()) recent(this.#requests, key, now - windowMs)
    for (const key of this.#copies.keys()) charges(this.#copies, key, now - budgetWindowMs)
    for (const [key, at] of this.#loads) if (now - at >= loadCooldownMs) this.#loads.delete(key)
    for (const caller of this.#holds.keys()) this.#activeHolds(caller, now)
    return {
      requests: Object.fromEntries(this.#requests),
      loads: Object.fromEntries(this.#loads),
      copies: Object.fromEntries(this.#copies),
      callerHolds: Object.fromEntries([...this.#holds].map(([caller, holds]) => [caller, Object.fromEntries(holds)])),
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

export type StagePlan =
  | { readonly action: 'copy'; readonly bytes: number }
  // Already on an SSD, or loaded from media only.
  | { readonly action: 'skip'; readonly reason: string }
  // count says whether a load of it still counts toward its use.
  | { readonly action: 'refuse'; readonly count: boolean; readonly reason: string }

const notInCatalog: StagePlan = { action: 'refuse', count: false, reason: 'not in the catalog' }

type Awaitable<T> = Promise<T> | T

export interface StageServiceOptions {
  // Throws when the connecting process can't be verified.
  readonly identify: (socket: Socket) => Awaitable<Caller>
  readonly log: (message: string) => void
  readonly plan: (aliases: readonly string[]) => Awaitable<ReadonlyMap<string, StagePlan>>
  readonly recordLoads: (loads: ReadonlyMap<string, number>) => Awaitable<void>
  // Records, where every placement and eviction reads it, that queued jobs wait on these aliases.
  readonly hold: (aliases: readonly string[], until: number) => Awaitable<void>
  // keep names the aliases still waiting in the copy queue, which a placement must not evict.
  readonly stage: (alias: string, keep: ReadonlySet<string>) => Awaitable<void>
  readonly afterQueue?: (keep: ReadonlySet<string>) => Awaitable<void>
  readonly limits?: Partial<StageLimitsConfig>
  readonly limitsState?: LimitsState
  readonly saveLimits?: (state: LimitsState) => Awaitable<void>
  readonly now?: () => number
  // Whether the caller is the host, whose loads count in full.
  readonly isHost?: (caller: Caller) => boolean
}

class StageQueue {
  readonly #options: StageServiceOptions
  readonly #pending = new Set<string>()
  readonly #loads = new Map<string, number>()
  #current: string | undefined
  #active = false
  #running: Promise<void> = Promise.resolve()
  #recording: Promise<void> = Promise.resolve()

  constructor(options: StageServiceOptions) {
    this.#options = options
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

  keep(): ReadonlySet<string> {
    return new Set([...this.#pending, ...(this.#current === undefined ? [] : [this.#current])])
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
    try {
      while (this.#pending.size > 0) {
        for (const alias of this.#pending) {
          this.#pending.delete(alias)
          this.#current = alias
          try {
            await this.#options.stage(alias, this.keep())
          } catch (error) {
            this.#options.log(message(error))
          }
          this.#current = undefined
        }
        try {
          await this.#options.afterQueue?.(this.keep())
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

// How long a reply may take to flush before the connection is dropped anyway.
const flushMs = 1000

// Ends with a full close, so a peer that keeps its own side open can't keep holding a connection slot.
function reply(socket: Socket, body: StageReply | { error: string }): void {
  const timer = setTimeout(() => { socket.destroy() }, flushMs)
  timer.unref()
  socket.end(`${JSON.stringify(body)}\n`, () => {
    clearTimeout(timer)
    socket.destroy()
  })
}

export interface StageService {
  readonly server: Server
  readonly idle: () => Promise<void>
  // Time of the last connection, or undefined while a connection is open or copies remain.
  readonly quietSince: () => number | undefined
}

const unverified: Caller = { key: '\0unverified', label: 'an unverified peer' }

// Copies run one at a time in arrival order while requests are answered immediately.
export function stageService(options: StageServiceOptions): StageService {
  const limits = { ...defaultLimits, ...options.limits }
  const quota = new StageLimits(limits, options.limitsState)
  const queue = new StageQueue(options)
  const now = options.now ?? Date.now
  const isHost = options.isHost ?? (() => false)
  const { log } = options

  const open = new Map<string, number>()
  const refusals = new Map<string, { next: number; suppressed: number }>()
  let connections = 0
  let lastConnection = now()
  let saving: Promise<void> | undefined
  let stale = false

  // At most one write runs, and one more follows it with the latest state however many changes came meanwhile.
  function saveLimits(): void {
    const { saveLimits: save } = options
    if (save === undefined) return
    stale = true
    saving ??= (async () => {
      while (stale) {
        stale = false
        try {
          await save(quota.snapshot(now()))
        } catch (error) {
          log(`local-models: stage limits not saved: ${message(error)}`)
        }
      }
      saving = undefined
    })()
  }

  // One line per caller per interval, so a flood of bad connections can't flood the journal.
  function refuse(socket: Socket, caller: Caller, problem: string): void {
    const at = now()
    const seen = refusals.get(caller.key)
    if (seen !== undefined && at < seen.next) seen.suppressed += 1
    else {
      const more = seen !== undefined && seen.suppressed > 0 ? ` (and ${seen.suppressed} more since the last report)` : ''
      log(`local-models: refused a stage request from ${caller.label}: ${problem}${more}`)
      refusals.set(caller.key, { next: at + limits.refusalLogMs, suppressed: 0 })
      if (refusals.size > 1024) for (const [key, entry] of refusals) if (entry.next < at) refusals.delete(key)
    }
    reply(socket, { error: problem })
  }

  async function identify(socket: Socket): Promise<{ caller: Caller; problem?: string }> {
    try {
      return { caller: await options.identify(socket) }
    } catch (error) {
      return { caller: unverified, problem: `could not verify the connecting process: ${message(error)}` }
    }
  }

  // Every connection counts against its caller before anything is read, and its slot is released when it closes.
  async function handle(socket: Socket, closed: Promise<void>): Promise<void> {
    const { caller, problem } = await identify(socket)
    // A refused connection changes no saved state, so a caller flooding the socket causes no writes.
    if (!quota.admitRequest(caller.key, now())) {
      refuse(socket, caller, 'too many stage requests; try again later')
      return
    }
    saveLimits()
    if (problem !== undefined) {
      refuse(socket, caller, problem)
      return
    }
    const count = open.get(caller.key) ?? 0
    if (count >= limits.callerConnections) {
      refuse(socket, caller, 'too many open stage connections')
      return
    }
    open.set(caller.key, count + 1)
    void closed.then(() => {
      const left = (open.get(caller.key) ?? 1) - 1
      if (left > 0) open.set(caller.key, left)
      else open.delete(caller.key)
    })
    const read = await readRequest(socket, limits.readTimeoutMs)
    if ('problem' in read) {
      refuse(socket, caller, read.problem)
      return
    }
    try {
      await serveRequest(socket, caller, read.request, now())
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
    const weight = isHost(caller) ? 1 : limits.remoteLoadWeight
    const held: string[] = []
    for (const alias of wanted) {
      const plan = plans.get(alias) ?? notInCatalog
      const countable = plan.action !== 'refuse' || plan.count
      if (kind === 'load' && countable && quota.countLoad(caller.key, alias, at)) loads.set(alias, weight)
      const refusal = plan.action === 'refuse' ? plan.reason : admit({ kind, caller, at }, alias, plan)
      if (refusal !== undefined) {
        result.refused[alias] = refusal
        continue
      }
      result.accepted.push(alias)
      if (kind === 'queued') held.push(alias)
    }
    queue.record(loads)
    if (held.length > 0) await holdAccepted(caller, held, plans, at)
    const refused = Object.entries(result.refused).map(([alias, why]) => `${alias} (${why})`)
    const refusedText = refused.length > 0 ? `; refused ${refused.join(', ')}` : ''
    log(`local-models: ${kind} request from ${caller.label}: ${result.accepted.join(', ') || 'nothing'} accepted${refusedText}`)
    reply(socket, result)
  }

  // A queued alias is held only once it is placed, and counts toward the caller's holds from then.
  function admit(
    { kind, caller, at }: { readonly kind: StageRequest['kind']; readonly caller: Caller; readonly at: number },
    alias: string, plan: Exclude<StagePlan, { action: 'refuse' }>,
  ): string | undefined {
    if (kind === 'queued' && !quota.canHold(caller.key, alias, at)) return 'too many models already held for this caller\'s queued jobs'
    const refusal = place(alias, plan, caller, at)
    if (refusal === undefined && kind === 'queued') quota.recordHold(caller.key, alias, at + limits.holdMs, at)
    return refusal
  }

  // Holds go only to placed aliases. A copy evicted between planning and the hold is queued again.
  async function holdAccepted(caller: Caller, aliases: readonly string[], plans: ReadonlyMap<string, StagePlan>, at: number): Promise<void> {
    const until = at + limits.holdMs
    try {
      await options.hold(aliases, until)
    } catch (error) {
      log(`local-models: holds for ${aliases.join(', ')} not recorded: ${message(error)}`)
      return
    }
    const skipped = aliases.filter(alias => plans.get(alias)?.action === 'skip')
    if (skipped.length === 0) return
    const again = await options.plan(skipped)
    for (const alias of skipped) {
      const plan = again.get(alias)
      if (plan?.action !== 'copy') continue
      const refusal = place(alias, plan, caller, at)
      if (refusal !== undefined) log(`local-models: ${alias} left its SSD before its hold and was not queued again: ${refusal}`)
    }
  }

  function place(alias: string, plan: Exclude<StagePlan, { action: 'refuse' }>, caller: Caller, at: number): string | undefined {
    if (plan.action === 'skip' || queue.has(alias)) return undefined
    if (queue.size >= limits.queueLimit) return 'the copy queue is full'
    if (!quota.chargeCopy(caller.key, plan.bytes, at)) return 'over the copy budget for today'
    queue.add(alias)
    return undefined
  }

  const server = createServer({ allowHalfOpen: true, pauseOnConnect: false }, socket => {
    connections += 1
    lastConnection = now()
    socket.on('error', () => { socket.destroy() })
    const closed = new Promise<void>(resolve => {
      socket.once('close', () => {
        connections -= 1
        lastConnection = now()
        resolve()
      })
    })
    // Nothing keeps a connection past its read deadline, the answer and the flush deadline.
    const deadline = setTimeout(() => { socket.destroy() }, limits.readTimeoutMs + limits.answerTimeoutMs + flushMs)
    deadline.unref()
    void closed.then(() => { clearTimeout(deadline) })
    handle(socket, closed).catch((error: unknown) => {
      log(`local-models: stage request failed: ${message(error)}`)
      socket.destroy()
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
