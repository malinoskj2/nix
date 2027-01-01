import { chmod, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

import { catalogSchema } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { addHolds } from './holds.ts'
import { hostCaller, identifyPeer } from './peer.ts'
import { limitsStateSchema, stageService } from './stage-service.ts'
import type { LimitsState, StagePlan } from './stage-service.ts'
import { hasCopy, requestSocket, sendRequest } from './staging.ts'
import { atomicJson, readJson } from './storage.ts'
import { cacheModel, rebalance, recordLoads, tierDirectories, tierReport, viewBytes, viewKeys } from './tier-cache.ts'
import { human } from './transfer.ts'

const log = (message: string): void => {
  process.stderr.write(`${message}\n`)
}

export async function stageCommand(aliases: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (aliases.length === 0) throw new Error('stage needs at least one ALIAS')
  const socket = requestSocket(env)
  const result = await sendRequest(socket, 'queued', aliases)
  if ('problem' in result) {
    log(`local-models: the host stage service didn't take the request: ${result.problem}`)
    return 1
  }
  const { accepted, refused } = result.reply
  if (accepted.length > 0) log(`local-models: the host will copy ${accepted.join(', ')} to the scratch SSD if it isn't there`)
  for (const [alias, reason] of Object.entries(refused)) log(`local-models: not staging ${alias}: ${reason}`)
  return accepted.length > 0 ? 0 : 1
}

async function loadCatalog(path: string): Promise<Catalog> {
  return catalogSchema.parse(await readJson(path))
}

async function planStage(root: string, catalog: Catalog, alias: string): Promise<StagePlan> {
  const entry = Object.hasOwn(catalog.entries, alias) ? catalog.entries[alias] : undefined
  if (entry === undefined) return { action: 'refuse', count: false, reason: 'not in the catalog' }
  if (entry.cacheTier === 'media') return { action: 'skip', reason: 'loads from media only' }
  let key: string | undefined
  let bytes: number
  try {
    key = viewKeys(root, catalog, [alias]).get(alias)
    bytes = await viewBytes(root, catalog, alias)
  } catch (error) {
    return { action: 'refuse', count: false, reason: error instanceof Error ? error.message : 'not ready on this host' }
  }
  if (key === undefined) return { action: 'refuse', count: false, reason: 'not ready on this host' }
  if (await hasCopy(tierDirectories(catalog), alias, key)) return { action: 'skip', reason: 'already on an SSD' }
  const limit = catalog.cacheTiers?.scratch.modelBelowBytes ?? 0
  if (bytes >= limit) return { action: 'refuse', count: true, reason: 'too large for the scratch SSD' }
  return { action: 'copy', bytes }
}

// Systemd passes the listening socket as fd 3; a path is for tests and manual runs.
function listenTarget(env: NodeJS.ProcessEnv, socketPath: string | undefined): { fd: number } | { path: string } {
  if (env['LISTEN_PID'] === String(process.pid) && Number(env['LISTEN_FDS']) >= 1) return { fd: 3 }
  return { path: socketPath ?? requestSocket(env) }
}

const idleExitMs = 10 * 60 * 1000

// Who asked for what is the host user's business, so the limits live outside the model root sandboxes read.
export function stageStateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['LOCAL_MODELS_STATE_DIR']
  if (configured !== undefined && configured !== '') return configured
  const state = env['XDG_STATE_HOME']
  return join(state !== undefined && state !== '' ? state : join(homedir(), '.local', 'state'), 'local-models')
}

async function readLimits(path: string): Promise<LimitsState | undefined> {
  const parsed = limitsStateSchema.safeParse(await readJson(path).catch(() => undefined))
  return parsed.success ? parsed.data : undefined
}

export async function serveStage(options: {
  readonly root: string
  readonly catalogPath: string
  readonly idleDays: number | undefined
  readonly socketPath: string | undefined
  readonly env?: NodeJS.ProcessEnv
}): Promise<number> {
  const { root, catalogPath, idleDays } = options
  const env = options.env ?? process.env
  if (env['LOCAL_MODELS_READ_ONLY'] === '1') throw new Error('stage-service requires a writable host')
  const stateDirectory = stageStateDirectory(env)
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  await chmod(stateDirectory, 0o700)
  const limitsPath = join(stateDirectory, 'stage-limits.json')
  const service = stageService({
    identify: identifyPeer,
    isHost: caller => caller.key === hostCaller,
    log,
    ...await readLimits(limitsPath).then(state => (state === undefined ? {} : { limitsState: state })),
    saveLimits: async state => { await atomicJson(limitsPath, state, 0o600) },
    hold: async (aliases, until) => { await addHolds(root, aliases, until) },
    plan: async aliases => {
      const catalog = await loadCatalog(catalogPath)
      const plans = new Map<string, StagePlan>()
      for (const alias of aliases) plans.set(alias, await planStage(root, catalog, alias))
      return plans
    },
    recordLoads: async loads => { await recordLoads(root, await loadCatalog(catalogPath), loads) },
    stage: async (alias, keep) => {
      log(`local-models: ${alias} ready at ${await cacheModel(root, await loadCatalog(catalogPath), alias, 'scratch', { manual: false, keep })}`)
    },
    afterQueue: async keep => { await rebalance(root, await loadCatalog(catalogPath), { idleDays, keep, log }) },
  })
  const { server } = service
  const target = listenTarget(env, options.socketPath)
  // Systemd creates its socket 0600; a socket this process creates gets the same mode from the start.
  const umask = 'path' in target ? process.umask(0o177) : undefined
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen('fd' in target ? { fd: target.fd } : { path: target.path }, () => {
        server.off('error', reject)
        resolve()
      })
    })
  } finally {
    if (umask !== undefined) process.umask(umask)
  }
  if ('path' in target) await chmod(target.path, 0o600)
  log(`local-models: stage service listening on ${'fd' in target ? 'the systemd socket' : target.path}`)
  // Systemd keeps the socket and starts the service again on the next connection, which also picks up new code.
  if ('fd' in target) {
    for (;;) {
      await delay(60_000)
      const quiet = service.quietSince()
      if (quiet !== undefined && Date.now() - quiet >= idleExitMs) break
    }
    server.close()
    await service.idle()
    log('local-models: stage service idle; exiting until the next request')
    return 0
  }
  await new Promise<void>(resolve => { server.once('close', resolve) })
  return 0
}

export async function rebalanceCommand(root: string, catalogPath: string, idleDays: number | undefined): Promise<number> {
  await rebalance(root, await loadCatalog(catalogPath), { idleDays, log })
  return 0
}

const print = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

export async function tierStatus(root: string, catalog: Catalog, idleDays: number | undefined): Promise<void> {
  if (catalog.cacheTiers === undefined) return
  for (const report of await tierReport(root, catalog, { idleDays })) {
    const free = Math.max(0, report.maxBytes - report.usedBytes - report.leftoverBytes)
    const used = `${human(report.usedBytes)} of ${human(report.maxBytes)}`
    print(`${report.tier} SSD (${report.directory}): ${used} in ${report.copies.length} copies, ${human(free)} free`)
    for (const copy of report.copies) print(`  ${copy.alias.padEnd(30)} ${human(copy.bytes).padStart(10)}  ${copy.why}`)
    if (report.leftovers.length > 0) {
      const names = report.leftovers.slice(0, 5).join(', ')
      print(`  ${report.leftovers.length} leftovers (${human(report.leftoverBytes)}), removed at the next placement or rebalance: ${names}`)
    }
  }
}

export const idleDaysSchema = z.coerce.number().positive()
