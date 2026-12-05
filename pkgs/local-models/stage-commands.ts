import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

import { catalogSchema } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { identifyPeer } from './peer.ts'
import { limitsStateSchema, stageService } from './stage-service.ts'
import type { LimitsState, StagePlan } from './stage-service.ts'
import { catalogBytes, hasCopy, requestSocket, sendRequest } from './staging.ts'
import { atomicJson, readJson } from './storage.ts'
import { cacheModel, rebalance, recordLoads, tierDirectories, tierReport, viewKeys } from './tier-cache.ts'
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
  const entry = catalog.entries[alias]
  if (entry === undefined) return { count: false, refusal: 'not in the catalog' }
  if (entry.cacheTier === 'media') return { copyBytes: 0 }
  let key: string | undefined
  try {
    key = viewKeys(root, catalog, [alias]).get(alias)
  } catch (error) {
    return { count: false, refusal: error instanceof Error ? error.message : 'not ready on this host' }
  }
  if (key === undefined) return { count: false, refusal: 'not ready on this host' }
  if (await hasCopy(tierDirectories(catalog), alias, key)) return { copyBytes: 0 }
  const bytes = catalogBytes(catalog, alias)
  const limit = catalog.cacheTiers?.scratch.modelBelowBytes ?? 0
  if (bytes >= limit) return { count: true, refusal: 'too large for the scratch SSD' }
  return { copyBytes: bytes }
}

// Systemd passes the listening socket as fd 3; a path is for tests and manual runs.
function listenTarget(env: NodeJS.ProcessEnv, socketPath: string | undefined): { fd: number } | { path: string } {
  if (env['LISTEN_PID'] === String(process.pid) && Number(env['LISTEN_FDS']) >= 1) return { fd: 3 }
  return { path: socketPath ?? requestSocket(env) }
}

const idleExitMs = 10 * 60 * 1000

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
  const limitsPath = join(root, '.state', 'stage-limits.json')
  const service = stageService({
    identify: identifyPeer,
    log,
    ...await readLimits(limitsPath).then(state => (state === undefined ? {} : { limitsState: state })),
    saveLimits: async state => { await atomicJson(limitsPath, state) },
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen('fd' in target ? { fd: target.fd } : { path: target.path }, () => {
      server.off('error', reject)
      resolve()
    })
  })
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
