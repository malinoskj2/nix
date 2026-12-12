import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { z } from 'zod'

const aliasPattern = /^[A-Za-z0-9][\w.-]*$/u
export const aliasName = z.string().regex(aliasPattern)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const gitSha1 = z.string().regex(/^[a-f0-9]{40}$/u)
const relativePath = z
  .string()
  .refine(
    (path) =>
      path.length > 0 &&
      !isAbsolute(path) &&
      !path.includes('\0') &&
      !path.split('/').includes('..') &&
      normalize(path).replace(/\/$/u, '') !== '.',
    'Unsafe relative path',
  )
const storePath = z.string().refine((path) => isAbsolute(path) && !path.includes('\0'))
export const repositoryName = z.string().regex(/^\w[\w.-]*\/\w[\w.-]*$/u)
  .refine((name) => !name.split('/').some((part) => /^\.+$/u.test(part)), 'Unsafe repository name')
const source = z.object({
  repository: repositoryName,
  revision: gitSha1,
})
const target = z.object({ target: relativePath })
const downloadable = target.extend({
  path: relativePath,
  size: z.number().int().nonnegative(),
  imports: z.array(z.string()).optional(),
})
const packaged = target
  .extend({
    storePath: storePath.refine((path) => normalize(path).startsWith('/nix/store/')),
  })
  .loose()
const standalone = downloadable
  .extend({
    storePath: z.never().optional(),
    url: z.url().refine((url) => url.startsWith('https://')),
    sha256,
  })
  .loose()
const hub = downloadable
  .extend(source.shape)
  .extend({
    storePath: z.never().optional(),
    url: z.never().optional(),
    sha256: sha256.optional(),
    gitSha1: gitSha1.optional(),
  })
  .loose()
  .refine(
    (file) => Boolean(file.sha256) !== Boolean(file.gitSha1),
    'Hub files need exactly one SHA-256 or Git blob hash',
  )

const fileSpec = z.union([packaged, standalone, hub])
const reference = z
  .object({
    file: relativePath,
    speaker: z.string(),
    audio: relativePath,
    textFile: relativePath,
  })
  .loose()
const extras = z
  .object({
    usage: relativePath.refine((path) => /^usage\/[\w.-]+\.md$/u.test(path), 'Usage notes live in usage/*.md').optional(),
    sources: z.array(repositoryName).optional(),
  })
  .strict()
const entry = z
  .object({
    kind: z.string(),
    files: z.array(fileSpec),
    enabled: z.boolean().optional(),
    compatibility: z.string().optional(),
    gated: z.boolean().optional(),
    unresolved: z.string().optional(),
    dependencies: z.array(aliasName).optional(),
    store: aliasName.optional(),
    cachePinned: z.boolean().optional(),
    cacheTier: z.enum(['scratch', 'media']).optional(),
    base: aliasName.optional(),
    loader: z.string().optional(),
    baseSources: z.array(source.loose()).optional(),
    views: z.record(relativePath, aliasName).optional(),
    referencePreparation: reference.optional(),
    extras: extras.optional(),
  })
  .loose()
const entries = z.record(aliasName, entry)
const mountSpec = z.object({
  types: z.array(z.string()).min(1),
  source: z.string().min(1),
})
const cacheTier = z.object({
  store: aliasName,
  maxBytes: z.number().int().positive(),
  modelBelowBytes: z.number().int().positive(),
  freeBytes: z.number().int().nonnegative(),
  mount: storePath.optional(),
  mountSpec: mountSpec.optional(),
  legacyPaths: z.array(storePath).optional(),
})
export const catalogSchema = z
  .object({
    entries,
    stores: z.record(aliasName, storePath).optional(),
    defaultStore: aliasName.optional(),
    storeReserves: z
      .record(aliasName, z.union([z.number().int().nonnegative(), z.bigint().nonnegative()]))
      .optional(),
    mountedStores: z.array(aliasName).optional(),
    storeMounts: z.record(aliasName, mountSpec).optional(),
    importCaches: z.array(z.string()).optional(),
    generation: z.string().optional(),
    cacheTiers: z.object({ scratch: cacheTier, install: cacheTier }).optional(),
    runtimeSources: z.record(repositoryName, gitSha1).optional(),
  })
  .loose()
export const retainedSchema = z.object({ entries, generation: z.string().optional() }).loose()

export type Catalog = z.infer<typeof catalogSchema>
export type Retained = z.infer<typeof retainedSchema>
export type Entry = z.infer<typeof entry>
export type ModelFile = z.infer<typeof fileSpec>
export type RemoteFile = z.infer<typeof hub> | z.infer<typeof standalone>
export type HubFile = z.infer<typeof hub>
export type TierConfig = z.infer<typeof cacheTier>
export type ReferenceSpec = z.infer<typeof reference>
export type Extras = z.infer<typeof extras>

export const packEngines = { strata: 'Strata', basalt: 'Basalt' } as const
export type PackEngine = keyof typeof packEngines

export function generatedPack(catalog: Catalog, path: string): { readonly engine: PackEngine; readonly alias: string } {
  const media = catalog.stores?.[catalog.defaultStore ?? '']
  const alias = aliasName.parse(basename(dirname(path)))
  const key = sha256.parse(basename(path))
  const engine = basename(dirname(dirname(path)))
  const source = catalog.entries[alias]
  // Strata packs keep their model's scratch tier. Basalt converts its checkpoint once, so that may stay on media.
  if (media === undefined || (engine !== 'strata' && engine !== 'basalt') ||
      path !== join(media, 'generated', engine, alias, key) || source === undefined ||
      (engine === 'strata' && source.cacheTier !== 'scratch')) {
    throw new Error('Expected a versioned Strata or Basalt pack in the media model store')
  }
  return { engine, alias }
}

export function generatedPackAlias(catalog: Catalog, path: string): string {
  const { engine, alias } = generatedPack(catalog, path)
  return `${engine}-pack-${alias}`
}

export function isPackaged(file: ModelFile): file is z.infer<typeof packaged> {
  return typeof file.storePath === 'string'
}

export function isStandalone(file: RemoteFile): file is z.infer<typeof standalone> {
  return typeof file.url === 'string'
}

export function digestOf(file: RemoteFile): string {
  const digest = file.sha256 ?? file.gitSha1
  if (typeof digest !== 'string') throw new TypeError('File digest is missing')
  return digest
}

export function repoFolder(file: HubFile): string {
  return `models--${file.repository.replace('/', '--')}`
}

function validateEntry(alias: string, entry: Entry, stores: NonNullable<Catalog['stores']>): void {
  const dependencies = entry.dependencies ?? []
  if (entry.store !== undefined && !Object.hasOwn(stores, entry.store))
    throw new Error(`Unknown store for ${alias}`)
  if (entry.kind === 'adapter' && (entry.unresolved ?? '') === '') {
    if (entry.base === undefined || !dependencies.includes(entry.base)) {
      throw new Error(`Adapter needs an explicit base dependency: ${alias}`)
    }
    if ((entry.loader ?? '') === '') throw new Error(`Adapter needs loader instructions: ${alias}`)
  }
  if (Object.values(entry.views ?? {}).some((dep) => !dependencies.includes(dep))) {
    throw new Error(`Views must declare dependencies: ${alias}`)
  }

  const preparation = entry.referencePreparation
  const outputs = preparation ? [preparation.audio, preparation.textFile] : []
  const paths = [...entry.files.map((file) => file.target), ...Object.keys(entry.views ?? {}), ...outputs].map(
    (path) => normalize(path).replace(/\/$/u, ''),
  )
  const targets = new Set(paths)
  if (
    targets.size !== paths.length ||
    paths.some((path) =>
      path.split('/').some((_part, index, parts) => index > 0 && targets.has(parts.slice(0, index).join('/'))),
    )
  ) {
    throw new Error(`Conflicting targets in ${alias}`)
  }
}

export function validate(catalog: Catalog): ReadonlyMap<string, Entry> {
  const stores = catalog.stores ?? {}
  if (
    catalog.stores
      ? catalog.defaultStore === undefined || !Object.hasOwn(stores, catalog.defaultStore)
      : catalog.defaultStore !== undefined && catalog.defaultStore !== 'root'
  ) {
    throw new Error('defaultStore must name a declared store')
  }
  for (const name of [...(catalog.mountedStores ?? []), ...Object.keys(catalog.storeReserves ?? {}), ...Object.keys(catalog.storeMounts ?? {})]) {
    if (!Object.hasOwn(stores, name)) throw new Error(`Unknown store: ${name}`)
  }
  if (catalog.cacheTiers !== undefined) {
    const { scratch, install } = catalog.cacheTiers
    if (!Object.hasOwn(stores, scratch.store) || !Object.hasOwn(stores, install.store) ||
        scratch.store === install.store || scratch.store === catalog.defaultStore ||
        install.store === catalog.defaultStore || catalog.defaultStore === undefined ||
        !catalog.mountedStores?.includes(catalog.defaultStore)) {
      throw new Error('Cache tiers need distinct stores and a mounted default source store')
    }
    if (new Set([stores[scratch.store], stores[install.store], stores[catalog.defaultStore]]).size !== 3) {
      throw new Error('Cache tier paths and media path must be distinct')
    }
    if (Object.values(catalog.entries).some((model) => model.store !== undefined && model.store !== catalog.defaultStore))
      throw new Error('Cache-enabled catalogs must place every model in the default source store')
  }

  for (const [alias, model] of Object.entries(catalog.entries)) {
    const sources = model.extras?.sources ?? []
    if (sources.some((name) => !Object.hasOwn(catalog.runtimeSources ?? {}, name)))
      throw new Error(`Extras name a source missing from runtimeSources: ${alias}`)
    const names = sources.map((name) => name.split('/')[1]?.toLowerCase())
    if (new Set(names).size !== names.length) throw new Error(`Extras sources share a folder name: ${alias}`)
  }

  const entries = new Map(Object.entries(catalog.entries))
  const order = new Map<string, Entry>()
  const visiting = new Set<string>()
  function visit(alias: string): void {
    if (visiting.has(alias)) throw new Error(`Dependency cycle: ${alias}`)
    if (order.has(alias)) return
    const entry = entries.get(alias)
    if (!entry) throw new Error(`Missing dependency: ${alias}`)
    visiting.add(alias)
    validateEntry(alias, entry, stores)
    for (const dependency of entry.dependencies ?? []) visit(dependency)
    if (entry.baseSources && entry.baseSources.length > 0) {
      const actual = new Set(
        entries.get(entry.base ?? '')?.files.map((f) => `${String(f.repository)}@${String(f.revision)}`),
      )
      const expected = new Set(entry.baseSources.map((f) => `${f.repository}@${f.revision}`))
      if (actual.size !== expected.size || [...expected].some((key) => !actual.has(key))) {
        throw new Error(`Adapter base revision differs from its verified selection: ${alias}`)
      }
    }
    visiting.delete(alias)
    order.set(alias, entry)
  }
  for (const alias of entries.keys()) visit(alias)
  return order
}

export function wantedAliases(order: ReadonlyMap<string, Entry>): ReadonlySet<string> {
  const wanted = new Set<string>()
  for (const [alias, entry] of [...order].reverse()) {
    if (entry.enabled !== false || wanted.has(alias)) {
      wanted.add(alias)
      for (const dep of entry.dependencies ?? []) wanted.add(dep)
    }
  }
  return wanted
}

function quote(value: string): string {
  return JSON.stringify(value).replaceAll(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

// Match the legacy sorted JSON encoding so deployed generations and view names remain valid.
function fingerprintJson(value: unknown): string {
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return `[${value.map(fingerprintJson).join(', ')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${quote(key)}: ${fingerprintJson(child)}`)
      .join(', ')}}`
  }
  return JSON.stringify(value)
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(fingerprintJson(value)).digest('hex')
}

export function viewIdentity(entry: Entry, dependencyViews: Readonly<Record<string, string>>): string {
  const files = entry.files.map((f) => [
    f.target,
    f.sha256 ?? null,
    f.gitSha1 ?? null,
    f.revision ?? null,
    f.storePath ?? null,
  ])
  return createHash('sha256')
    .update(fingerprintJson(files))
    .update(fingerprintJson(entry.referencePreparation ?? null))
    .update(fingerprintJson(dependencyViews))
    .digest('hex')
}

export function split(catalog: Catalog): { consumer: Catalog; retained: Retained } {
  const wanted = wantedAliases(validate(catalog))
  const generation = fingerprint(catalog)
  const consumerEntries: [string, Entry][] = []
  const retainedEntries: [string, Entry][] = []
  for (const [alias, entry] of Object.entries(catalog.entries)) {
    const enabled = wanted.has(alias)
    const target = enabled ? consumerEntries : retainedEntries
    target.push([alias, { ...entry, enabled }])
  }
  return {
    consumer: { ...catalog, generation, entries: Object.fromEntries(consumerEntries) },
    retained: { generation, entries: Object.fromEntries(retainedEntries) },
  }
}
