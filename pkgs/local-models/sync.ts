import { mkdir, readlink, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { Cache, destination, mediaDestination } from './cache.ts'
import { fingerprint, isPackaged, isStandalone, validate, viewIdentity, wantedAliases } from './catalog.ts'
import type { Catalog, Entry, ModelFile, Retained } from './catalog.ts'
import { prune } from './prune.ts'
import { prepareReference } from './reference.ts'
import { atomicJson, errorName, link, lockFile, readJson, statIfPresent, stampsSchema, Stores, withLock } from './storage.ts'
import type { mountIdentity } from './storage.ts'
import { HttpTransferError } from './transfer.ts'
import type { HubSettings, Watch } from './transfer.ts'
import { publishTierAlias, sourceAliases, sourceUseLock, tierLock } from './tier-cache.ts'

type FileReport = { readonly target: string } & (
  | { readonly status: 'ready'; readonly path: string }
  | { readonly status: 'missing' | 'blocked'; readonly error: string }
)

interface Item {
  readonly path: string
  readonly store: string
  readonly kind: string
  readonly compatibility: string
  readonly files: readonly FileReport[]
}

interface Failure {
  readonly status: 'missing' | 'blocked' | 'unresolved'
  readonly reason: string
}
type Result = Item &
  (
    | { readonly status: 'ready'; readonly consumerReady: boolean }
    | (Failure & { readonly consumerReady: false })
  )

export interface SyncSettings {
  readonly root: string
  readonly hub: HubSettings
  readonly watch: Watch
  readonly log: (message: string) => void
  readonly mountIdentity?: typeof mountIdentity
  readonly beforeRemoval?: () => Promise<void>
}

function logField(value: string): string {
  return value
    .replaceAll(/https?:\/\/\S+|hf_[a-z0-9]+/giu, '[redacted]')
    .replaceAll(/[\p{C}\p{Zl}\p{Zp}]/gu, '?')
    .slice(0, 256)
}

export class Sync {
  readonly stores: Stores
  readonly cache: Cache
  readonly #order: ReadonlyMap<string, Entry>
  readonly #wanted: ReadonlySet<string>
  readonly #settings: SyncSettings
  readonly #fingerprint: string
  readonly #tiered: boolean

  private constructor(
    catalog: Catalog,
    order: ReadonlyMap<string, Entry>,
    settings: SyncSettings,
    stamps: Readonly<Record<string, ReturnType<typeof stampsSchema.parse>[string]>>,
  ) {
    this.#order = order
    this.#wanted = wantedAliases(order)
    this.#settings = settings
    this.#fingerprint = fingerprint(catalog)
    this.#tiered = catalog.cacheTiers !== undefined
    this.stores = new Stores(
      catalog.stores ?? { root: settings.root },
      catalog.defaultStore ?? 'root',
      catalog.mountedStores ?? [],
      {
        reserves: catalog.storeReserves ?? {},
        ...(settings.mountIdentity ? { mountIdentity: settings.mountIdentity } : {}),
      },
    )
    this.cache = new Cache(join(settings.root, '.state', 'verified.json'), stamps, {
      stores: this.stores,
      importCaches: catalog.importCaches ?? [],
      hub: settings.hub,
      watch: settings.watch,
      log: settings.log,
    })
  }

  static async create(catalog: Catalog, retained: Retained | undefined, settings: SyncSettings): Promise<Sync> {
    for (const alias of Object.keys(retained?.entries ?? {})) {
      if (Object.hasOwn(catalog.entries, alias))
        throw new Error('Retained entries must not also be in the catalog')
    }
    const disabled: [string, Entry][] = Object.entries(retained?.entries ?? {}).map(([alias, entry]) => [
      alias,
      { ...entry, enabled: false },
    ])
    const order = validate({ ...catalog, entries: { ...catalog.entries, ...Object.fromEntries(disabled) } })
    const path = join(settings.root, '.state', 'verified.json')
    const stamps = (await statIfPresent(path)) ? stampsSchema.parse(await readJson(path)) : {}
    return new Sync(catalog, order, settings, stamps)
  }

  #fileFailure(file: ModelFile, error: unknown, gated: boolean, label: string): FileReport {
    const name = errorName(error)
    if (!(error instanceof HttpTransferError) || isPackaged(file)) {
      this.#settings.log(`${label}: missing (${name})`)
      return { target: file.target, status: 'missing', error: name }
    }

    const hubFile = isStandalone(file) ? undefined : file
    const status = hubFile && error.requiresHubAccess(gated) ? 'blocked' : 'missing'
    const path = logField(file.path)
    const source = hubFile ? `${logField(hubFile.repository)}/${path}` : path
    this.#settings.log(`${name}: ${error.message} for ${source}`)
    return { target: file.target, status, error: name }
  }

  async #files(alias: string, entry: Entry, store: string): Promise<FileReport[]> {
    const files: FileReport[] = []
    for (const file of entry.files) {
      const label = `${alias}: ${file.target}`
      try {
        const path = await (this.#tiered ? this.cache.materializePackaged(file, store, label) : this.cache.obtain(file, store, label))
        await this.cache.save()
        files.push({ target: file.target, path, status: 'ready' })
      } catch (error) {
        files.push(this.#fileFailure(file, error, entry.gated ?? false, label))
      }
    }
    return files
  }

  async #publish(
    alias: string,
    entry: Entry,
    store: string,
    dependencyViews: Record<string, string>,
  ): Promise<Failure | undefined> {
    const files = entry.files.map(file => ({
      target: file.target,
      source: this.#tiered ? mediaDestination(file, store) : destination(file, store),
      managed: this.#tiered || !isPackaged(file),
    }))
    try {
      for (const file of files.filter(file => file.managed)) await this.stores.verify(store, file.source)
    } catch (error) {
      return { status: 'missing', reason: `Store changed before publication: ${errorName(error)}` }
    }
    const root = this.#settings.root
    const key = viewIdentity(entry, dependencyViews)
    const view = join(root, 'views', alias, key)
    await mkdir(view, { recursive: true })
    for (const file of files) await link(file.source, join(view, file.target))
    if (entry.referencePreparation) {
      try {
        await prepareReference(view, entry.referencePreparation)
      } catch (error) {
        return { status: 'missing', reason: `Reference preparation failed: ${errorName(error)}` }
      }
    }
    for (const [name, path] of Object.entries(dependencyViews)) await link(path, join(view, name))
    if (files.some(file => file.managed)) {
      try {
        await this.stores.verify(store)
      } catch (error) {
        return { status: 'missing', reason: `Store changed before publication: ${errorName(error)}` }
      }
    }
    if (this.#tiered) await publishTierAlias(root, view, alias, key)
    else await link(view, join(root, 'by-name', alias))
    return undefined
  }

  async #entry(alias: string, entry: Entry, report: ReadonlyMap<string, Result>): Promise<Result> {
    const { root, log } = this.#settings
    const storeName = entry.store ?? this.stores.defaultName
    const item: Item = {
      path: join(this.#tiered ? sourceAliases(root) : join(root, 'by-name'), alias),
      store: storeName,
      kind: entry.kind,
      compatibility: entry.compatibility ?? 'unverified',
      files: [],
    }
    if (entry.unresolved !== undefined && entry.unresolved.length > 0) {
      return { ...item, status: 'unresolved', reason: entry.unresolved, consumerReady: false }
    }
    const store = this.stores.path(storeName)
    if ((this.#tiered || entry.files.some((file) => !isPackaged(file))) && !(await this.stores.available(store))) {
      log(`${alias}: store ${storeName} unavailable`)
      return {
        ...item,
        status: 'missing',
        reason: `Store ${storeName} at ${store} is unavailable`,
        consumerReady: false,
      }
    }
    const files = await this.#files(alias, entry, store)
    if (files.some((file) => file.status !== 'ready')) {
      return files.some((file) => file.status === 'blocked')
        ? {
            ...item,
            files,
            status: 'blocked',
            reason: 'Check host credential and repository access',
            consumerReady: false,
          }
        : {
            ...item,
            files,
            status: 'missing',
            reason: 'Required files missing or failed verification; inspect service logs',
            consumerReady: false,
          }
    }
    const deps = entry.dependencies ?? []
    if (deps.some((dep) => report.get(dep)?.status !== 'ready')) {
      return {
        ...item,
        files,
        status: 'unresolved',
        reason: 'Required dependency is not ready',
        consumerReady: false,
      }
    }
    const dependencyViews: [string, string][] = []
    const aliases = this.#tiered ? sourceAliases(root) : join(root, 'by-name')
    const resolveAlias = this.#tiered ? readlink : realpath
    for (const [name, dep] of Object.entries(entry.views ?? {})) {
      dependencyViews.push([name, await resolveAlias(join(aliases, dep))])
    }
    const failure = await this.#publish(alias, entry, store, Object.fromEntries(dependencyViews))
    if (failure) return { ...item, files, ...failure, consumerReady: false }
    return {
      ...item,
      files,
      status: 'ready',
      consumerReady: entry.compatibility === 'validated' && deps.every((dep) => report.get(dep)?.consumerReady),
    }
  }

  async reconcile(options: { readonly pruneAfter: boolean }): Promise<boolean> {
    const { root, log } = this.#settings
    const report = new Map<string, Result>()
    const failures: string[] = []
    let complete = true
    const save = async ({ complete }: { complete: boolean }): Promise<void> =>
      atomicJson(join(root, 'readiness.json'), {
        catalogFingerprint: this.#fingerprint,
        updatedAt: Date.now() / 1000,
        entries: Object.fromEntries(report),
        complete,
      })

    // Publish pending state before any repair can invalidate an earlier ready result.
    await save({ complete: false })
    for (const [alias, entry] of this.#order) {
      if (!this.#wanted.has(alias)) continue
      const result = await this.#entry(alias, entry, report)
      report.set(alias, result)
      await save({ complete: false })
      if (result.status !== 'ready') {
        complete = false
        if (result.status !== 'unresolved') failures.push(alias)
      }
    }
    for (const [alias, result] of report) {
      if (result.status !== 'ready') log(`${alias}: ${result.status}: ${result.reason}`)
    }
    if (this.#tiered) await this.#importRetained()
    if (failures.length) log(`Sync failed for ${failures.length} entries: ${failures.join(', ')}`)
    await this.cache.save()
    await save({ complete })
    const pruned = options.pruneAfter ? await this.prune('apply', log) : true
    return !failures.length && pruned
  }

  async #importRetained(): Promise<void> {
    const store = this.stores.path(this.stores.defaultName)
    if (!(await this.stores.available(store))) return
    for (const [alias, entry] of this.#order) {
      if (this.#wanted.has(alias)) continue
      for (const file of entry.files) {
        if (isPackaged(file)) continue
        try {
          if (await this.cache.importAvailable(file, store, `${alias}: ${file.target}`)) await this.cache.save()
        } catch (error) {
          this.#settings.log(`${alias}: retained import failed (${errorName(error)})`)
        }
      }
    }
  }

  async prune(mode: 'dry-run' | 'apply', log: (message: string) => void): Promise<boolean> {
    const { root } = this.#settings
    const run = async (): Promise<boolean> => prune(
      {
        root,
        ...(this.#tiered ? { sourceAliases: sourceAliases(root) } : {}),
        entries: this.#order,
        wanted: this.#wanted,
        cache: this.cache,
        stores: this.stores,
        log,
        ...(this.#settings.beforeRemoval ? { beforeRemoval: this.#settings.beforeRemoval } : {}),
      },
      mode,
    )
    if (!this.#tiered || mode === 'dry-run') return run()
    return withLock(tierLock(root), async () => {
      const lease = await lockFile(sourceUseLock(root), 'try-exclusive')
      if (lease === undefined) {
        log('prune: deferred while a model launcher holds a lease')
        return true
      }
      try {
        return await run()
      } finally {
        await lease.close()
      }
    })
  }
}
