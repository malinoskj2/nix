import { setTimeout as delay } from 'node:timers/promises'

import type { Catalog } from './catalog.ts'
import { awaitStage, hasCopy, progressIntervalMs } from './staging.ts'
import { mountIdentity } from './storage.ts'
import { leaseCachedModels, sandboxModels, selectModels, tierDirectories, viewBytes, viewKeys } from './tier-cache.ts'
import type { SandboxStoreIdentities } from './tier-cache.ts'

type Selection = Awaited<ReturnType<typeof sandboxModels>>

export interface Load {
  readonly root: string
  readonly catalog: Catalog
  readonly aliases: readonly string[]
  readonly generated?: string
  readonly env: NodeJS.ProcessEnv
  readonly log: (message: string) => void
}

const stageAppearMs = 15_000
const stageStallMs = 180_000
const lockPatienceMs = 10_000

async function awaitStaging({ root, catalog, aliases, env, log }: Load, accepted: ReadonlySet<string>): Promise<void> {
  if (env['LOCAL_MODELS_STAGE_WAIT'] === '0') return
  const directories = tierDirectories(catalog)
  const keys = viewKeys(root, catalog, aliases)
  const limit = catalog.cacheTiers?.scratch.modelBelowBytes ?? 0
  const intervalMs = progressIntervalMs(env) || 300_000
  for (const [alias, key] of keys) {
    const policy = catalog.entries[alias]?.cacheTier
    if (policy === 'media' || await hasCopy(directories, alias, key)) continue
    const appearMs = accepted.has(alias) && await viewBytes(root, catalog, alias) < limit ? stageAppearMs : 0
    await awaitStage(directories, alias, key, { log, intervalMs, stallMs: stageStallMs, appearMs })
  }
}

function requested({ aliases, generated }: Load) {
  return { aliases, ...(generated === undefined ? {} : { generated }) }
}

export async function selectInSandbox(load: Load, accepted: ReadonlySet<string>, stores: SandboxStoreIdentities): Promise<Selection> {
  await awaitStaging(load, accepted)
  return sandboxModels(load.root, load.catalog, requested(load), { stores })
}

// Undefined when another process kept the tiers locked, usually for a long copy.
export async function selectOnHost(load: Load): Promise<Selection | undefined> {
  await awaitStaging(load, new Set())
  const deadline = Date.now() + lockPatienceMs
  for (;;) {
    const selection = await selectModels(load.root, load.catalog, requested(load), mountIdentity, { wait: false })
    if (selection !== undefined || Date.now() >= deadline) return selection
    await delay(250)
  }
}

export async function selectCopies(load: Load): Promise<Selection> {
  return leaseCachedModels(load.root, load.catalog, requested(load))
}
