import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { aliasName } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { LoadProgress, modelFiles } from './load-progress.ts'
import type { LoadModel, Residency } from './load-progress.ts'
import { awaitStage, hasCopy, progressIntervalMs, requestSocket, sendRequest } from './staging.ts'
import { link, mountIdentity } from './storage.ts'
import { leaseCachedModels, sandboxModels, selectModels, tierDirectories, viewBytes, viewKeys } from './tier-cache.ts'
import type { SandboxStoreIdentities } from './tier-cache.ts'

interface Launch {
  readonly aliases: readonly string[]
  readonly generated?: string
  readonly command: readonly string[]
  readonly root: string
  readonly catalog: Catalog
  readonly sandboxStores?: SandboxStoreIdentities
  readonly env?: NodeJS.ProcessEnv
  readonly residency?: Residency
}

const log = (message: string): void => {
  process.stderr.write(`${message}\n`)
}
const progressFloorBytes = 1024 ** 3
const stageAppearMs = 15_000
const stageStallMs = 180_000
const lockPatienceMs = 10_000

async function awaitStaging(options: {
  readonly root: string
  readonly catalog: Catalog
  readonly aliases: readonly string[]
  readonly requested: ReadonlySet<string>
  readonly env: NodeJS.ProcessEnv
}): Promise<void> {
  const { root, catalog, aliases, requested, env } = options
  if (env['LOCAL_MODELS_STAGE_WAIT'] === '0') return
  const directories = tierDirectories(catalog)
  const keys = viewKeys(root, catalog, aliases)
  const limit = catalog.cacheTiers?.scratch.modelBelowBytes ?? 0
  const intervalMs = progressIntervalMs(env) || 300_000
  for (const [alias, key] of keys) {
    const policy = catalog.entries[alias]?.cacheTier
    if (policy === 'media' || await hasCopy(directories, alias, key)) continue
    const appearMs = requested.has(alias) && await viewBytes(root, catalog, alias) < limit ? stageAppearMs : 0
    await awaitStage(directories, alias, key, { log, intervalMs, stallMs: stageStallMs, appearMs })
  }
}

function sourceLabel(catalog: Catalog, path: string): string {
  for (const [tier, directory] of tierDirectories(catalog)) {
    if (path.startsWith(`${directory}/`)) return `the ${tier} SSD`
  }
  return 'media'
}

async function progressFor(catalog: Catalog, paths: ReadonlyMap<string, string>, options: {
  readonly env: NodeJS.ProcessEnv
  readonly residency: Residency | undefined
}): Promise<LoadProgress | undefined> {
  const intervalMs = progressIntervalMs(options.env)
  if (intervalMs === 0) return undefined
  const models: LoadModel[] = []
  for (const [alias, path] of paths) {
    models.push({ label: `${alias} from ${sourceLabel(catalog, path)}`, files: await modelFiles(path) })
  }
  const total = models.reduce((sum, model) => sum + model.files.reduce((bytes, file) => bytes + file.size, 0), 0)
  if (total < progressFloorBytes) return undefined
  const progress = new LoadProgress(models, {
    log, intervalMs, ...(options.residency === undefined ? {} : { residency: options.residency }),
  })
  await progress.begin()
  return progress
}

// Asks the host to count this load and copy the models to an SSD; a refusal only costs the copy.
async function requestLoad(env: NodeJS.ProcessEnv, aliases: readonly string[]): Promise<ReadonlySet<string>> {
  if (aliases.length === 0) return new Set()
  const socket = requestSocket(env)
  const result = await sendRequest(socket, 'load', aliases)
  if ('problem' in result) {
    log(`local-models: the host stage service didn't take the request (${result.problem}); loading without an SSD copy`)
    return new Set()
  }
  for (const [alias, reason] of Object.entries(result.reply.refused)) log(`local-models: not staging ${alias}: ${reason}`)
  return new Set(result.reply.accepted)
}

async function select(launch: Launch, requested: { aliases: string[]; generated?: string }, env: NodeJS.ProcessEnv) {
  const { root, catalog, sandboxStores } = launch
  const accepted = sandboxStores === undefined ? new Set<string>() : await requestLoad(env, requested.aliases)
  await awaitStaging({ root, catalog, aliases: requested.aliases, env, requested: accepted })
  if (sandboxStores !== undefined) return sandboxModels(root, catalog, requested, { stores: sandboxStores })
  const deadline = Date.now() + lockPatienceMs
  for (;;) {
    const selection = await selectModels(root, catalog, requested, mountIdentity, { wait: false })
    if (selection !== undefined) return selection
    if (Date.now() >= deadline) break
    await delay(250)
  }
  log('local-models: the model cache is busy, usually with a long copy; using copies already on the SSDs')
  await requestLoad(env, requested.aliases)
  return leaseCachedModels(root, catalog, requested)
}

export async function launch(options: Launch): Promise<number> {
  const { aliases, generated, command, catalog } = options
  const env = options.env ?? process.env
  const wanted = [...new Set(aliases.map(alias => aliasName.parse(alias)))]
  const [executable, ...args] = command
  if ((wanted.length === 0 && generated === undefined) || executable === undefined) {
    throw new Error('run needs at least one ALIAS and -- COMMAND')
  }
  if (catalog.cacheTiers === undefined) {
    throw new Error('Model tiers are not configured in this catalog')
  }
  const requested = { aliases: wanted, ...(generated === undefined ? {} : { generated }) }
  const selection = await select(options, requested, env)
  let directory: string | undefined
  let stopProgress: (() => void) | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'model-load-'))
    for (const [alias, path] of selection.paths) await link(path, join(directory, alias))
    const artifact = generated === undefined ? undefined : [...selection.paths.values()].at(-1)
    const progress = await progressFor(catalog, selection.paths, { env, residency: options.residency })
      .catch(() => undefined)
    // Pass the leases to the child as well so a wrapper crash does not release them on error.
    const child = spawn(executable, args, {
      env: {
        ...env,
        MODEL_LOAD_ROOT: wanted.length > 0 ? directory : env['MODEL_LOAD_ROOT'],
        ...(artifact === undefined ? {} : { MODEL_GENERATED_PATH: artifact }),
        MODEL_ROOT: options.root,
        ...(selection.paths.has('img2video') ? { IMG2VIDEO_MODELS: join(directory, 'img2video') } : {}),
        ...(selection.paths.has('sam3.1') ? { SAM: join(directory, 'sam3.1') } : {}),
      },
      stdio: ['inherit', 'inherit', 'inherit', ...selection.leases.map(lease => lease.fd)],
    })
    progress?.track(child.pid)
    stopProgress = progress?.watch()
    const terminate = (): void => { child.kill('SIGTERM') }
    const interrupt = (): void => { child.kill('SIGINT') }
    process.on('SIGTERM', terminate)
    process.on('SIGINT', interrupt)
    try {
      return await new Promise<number>((accept, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => accept(code ?? 128 + constants.signals[signal ?? 'SIGTERM']))
      })
    } finally {
      process.off('SIGTERM', terminate)
      process.off('SIGINT', interrupt)
    }
  } finally {
    stopProgress?.()
    try {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  }
}
