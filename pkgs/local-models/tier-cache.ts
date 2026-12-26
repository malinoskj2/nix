import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readlink, realpath, rename, rm, stat, statfs } from 'node:fs/promises'
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { z } from 'zod'

import { aliasName, wantedAliases, generatedPackAlias, isPackaged, validate, viewIdentity } from './catalog.ts'
import type { Catalog, Entry, TierConfig } from './catalog.ts'
import { heldUntil, unlessHeld } from './holds.ts'
import { cachePathsInUse } from './prune.ts'
import { legacyReferences, retireLegacySnapshots, ssdRetirements } from './ssd-retirement.ts'
import type { RetirementLog, RetirementMode } from './ssd-retirement.ts'
import { reportStaging, stagingMarker } from './staging.ts'
import type { StagingMarker } from './staging.ts'
import { atomicJson, children, hasCode, link, lockFile, mountIdentity, PinnedDirectory, pinMount, readJson, statIfPresent, tryLockExisting, withLock, within } from './storage.ts'
import { byUse, scoreAt, usageSchema } from './tier-policy.ts'
import type { Usage } from './tier-policy.ts'
import { duration, human } from './transfer.ts'

const viewKey = z.string().regex(/^[a-f0-9]{64}$/u)
const copyMarker = 'manifest.json'
const copySchema = z.object({
  alias: aliasName,
  key: viewKey,
  bytes: z.number().int().nonnegative(),
  pinned: z.boolean(),
  generated: z.boolean().default(false),
  inventory: z.record(z.string(), z.number().int().nonnegative()).optional(),
})
type Manifest = z.infer<typeof copySchema>
type IdentifyMount = typeof mountIdentity
interface Copy extends Manifest {
  readonly path: string
  readonly placed?: number
}
export const cacheTierName = z.enum(['scratch', 'install'])
type CacheTierName = z.infer<typeof cacheTierName>
interface Tier extends TierConfig {
  readonly name: CacheTierName
  readonly directory: string
  readonly storePath: string
  readonly mountId: string | undefined
  readonly identifyMount: IdentifyMount
  readonly pinnedStore: PinnedDirectory
  cacheDir: PinnedDirectory | undefined
  // Entries with a missing or invalid manifest; they block only their own name until tidyTier removes them.
  readonly invalid: string[]
  readonly copies: Map<string, Copy>
}
interface ViewIdentity {
  readonly alias: string
  readonly key: string
  readonly path: string
}
interface CatalogView extends ViewIdentity {
  readonly kind: 'catalog'
  readonly entry: Entry
}
interface GeneratedView extends ViewIdentity {
  readonly kind: 'generated'
}
type View = CatalogView | GeneratedView
interface Selection {
  readonly paths: ReadonlyMap<string, string>
  readonly leases: readonly FileHandle[]
}

export function tierLock(root: string): string {
  return join(root, '.state', 'tier-cache.lock')
}

function loadLock(root: string, alias: string): string {
  return join(root, '.state', 'tier-leases', alias)
}

export function sourceAliases(root: string): string {
  return join(root, 'source-by-name')
}

async function symlinkTarget(path: string): Promise<string | undefined> {
  try {
    return await readlink(path)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
}

export async function publishTierAlias(root: string, view: string, alias: string, key: string): Promise<void> {
  await withLock(tierLock(root), async () => {
    await link(view, join(sourceAliases(root), alias))
    const path = join(root, 'by-name', alias)
    const previous = await symlinkTarget(path)
    if (!previous?.endsWith(`/tier-cache/${alias}-${key}/model`) || !(await statIfPresent(previous).catch(() => undefined))) {
      await link(view, path)
    }
  })
}

function viewOrder(root: string, entries: ReadonlyMap<string, Entry>): ReadonlyMap<string, CatalogView> {
  const views = new Map<string, CatalogView>()
  for (const [alias, entry] of entries) {
    const dependencies = Object.entries(entry.views ?? {}).map(([name, dep]): [string, string] => {
      const view = views.get(dep)
      if (view === undefined) throw new Error(`Missing view for ${dep}`)
      return [name, view.path]
    })
    const key = viewIdentity(entry, Object.fromEntries(dependencies))
    views.set(alias, { kind: 'catalog', alias, key, entry, path: join(root, 'views', alias, key) })
  }
  return views
}

async function readTier(
  config: TierConfig, name: Tier['name'], catalog: Catalog, identifyMount: IdentifyMount,
): Promise<Tier | undefined> {
  const storePath = catalog.stores?.[config.store]
  if (storePath === undefined) throw new Error(`Unknown cache store ${config.store}`)
  let pinnedStore: PinnedDirectory | undefined
  let cacheDir: PinnedDirectory | undefined
  const directory = join(storePath, 'tier-cache')
  const copies = new Map<string, Copy>()
  try {
    const mountId = config.mount === undefined ? undefined : await identifyMount(config.mount, config.mountSpec)
    if (config.mount !== undefined && mountId === undefined) return undefined
    pinnedStore = await pinTierStore(storePath, config, identifyMount)
    if (await statIfPresent(join(pinnedStore.path, 'tier-cache'), { follow: false })) {
      cacheDir = await pinnedStore.directory('tier-cache', 'read')
    }
    const invalid = cacheDir === undefined ? [] : await readCopies(cacheDir, { directory, copies })
    return { ...config, name, storePath, mountId, directory, copies, identifyMount, pinnedStore, cacheDir, invalid }
  } catch (error) {
    await cacheDir?.close()
    await pinnedStore?.close()
    cacheDiagnostic(name, error)
    return undefined
  }
}

async function pinTierStore(store: string, config: TierConfig, identify: IdentifyMount): Promise<PinnedDirectory> {
  const { mount } = config
  if (mount === undefined) return PinnedDirectory.open(store)
  if (!within(store, mount)) throw new Error(`Cache store ${store} is outside ${mount}`)
  const anchor = await pinMount(mount, identify, config.mountSpec)
  if (store === mount) return anchor
  try {
    return await anchor.directory(relative(mount, store), 'read')
  } finally {
    await anchor.close()
  }
}

function cacheDiagnostic(tier: Tier['name'], error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  process.stderr.write(`local-models: ${tier} cache unavailable for this operation: ${detail}\n`)
}

async function readCopies(cacheDir: PinnedDirectory, { directory, copies }: Pick<Tier, 'directory' | 'copies'>): Promise<string[]> {
  const invalid: string[] = []
  for (const entry of await children(cacheDir.path)) {
    if (entry.name.startsWith('.')) continue
    const path = join(directory, entry.name)
    try {
      if (!entry.isDirectory()) throw new Error(`Not a cache copy at ${path}`)
      const manifest = copySchema.parse(await readJson(join(cacheDir.path, entry.name, copyMarker)))
      if (entry.name !== copyName(manifest)) throw new Error(`Invalid cache manifest at ${path}`)
      const placed = (await statIfPresent(join(cacheDir.path, entry.name, copyMarker), { follow: false }))?.mtimeMs
      copies.set(entry.name, { ...manifest, path, ...(placed === undefined ? {} : { placed: Number(placed) }) })
    } catch {
      invalid.push(entry.name)
    }
  }
  return invalid
}

function leftover(tier: Tier, name: string): string | undefined {
  if (name.startsWith('.stage-')) return 'an interrupted copy'
  if (name.startsWith('.discard-')) return 'an interrupted eviction'
  return tier.invalid.includes(name) ? 'an entry without a valid manifest' : undefined
}

async function entryInUse(path: string): Promise<boolean> {
  const info = await statIfPresent(path, { follow: false })
  if (info === undefined) return false
  // A lease holds the manifest open, including this process's own, so only the rest of the entry counts.
  const paths = info.isDirectory()
    ? (await children(path)).filter(child => child.name !== copyMarker).map(child => join(path, child.name))
    : [path]
  return (await cachePathsInUse(paths)).size > 0
}

type Claim = { readonly leases: readonly FileHandle[] } | { readonly kept: string }

// An entry whose manifest broke may still be a copy a running job leases or reads, so it gets an eviction's checks.
async function claimLeftover(root: string, directory: PinnedDirectory, name: string): Promise<Claim> {
  const path = join(directory.path, name)
  const leases: FileHandle[] = []
  let claimed = false
  try {
    const alias = /^(.+)-[a-f0-9]{64}$/u.exec(name)?.[1]
    if (alias !== undefined && aliasName.safeParse(alias).success) {
      const lease = await lockFile(loadLock(root, alias), 'try-exclusive')
      if (lease === undefined) return { kept: `a running job leases ${alias}` }
      leases.push(lease)
    }
    if ((await statIfPresent(path, { follow: false }))?.isDirectory() && await statIfPresent(join(path, copyMarker), { follow: false })) {
      const lease = await tryLockExisting(join(path, copyMarker), 'try-exclusive')
      if (lease === undefined) return { kept: 'a running job leases this copy' }
      leases.push(lease)
    }
    if (await entryInUse(path)) return { kept: 'a running job has its files open or mapped' }
    claimed = true
    return { leases }
  } catch (error) {
    return { kept: `it could not be checked: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    if (!claimed) for (const lease of leases) await lease.close()
  }
}

// Callers hold the tier lock, which every copy's rsync inherits, so no leftover here has a live writer.
// Sandboxes mount the tiers read-only, so nothing a sandbox wrote can be here.
async function tidyTier(root: string, tier: Tier, directory: PinnedDirectory): Promise<void> {
  for (const child of await children(directory.path)) {
    const what = leftover(tier, child.name)
    if (what === undefined) continue
    const path = join(directory.path, child.name)
    const claim = await claimLeftover(root, directory, child.name)
    if ('kept' in claim) {
      process.stderr.write(`local-models: left ${what}, ${child.name}, on ${tier.name}: ${claim.kept}\n`)
      continue
    }
    const { leases } = claim
    try {
      const bytes = await residualBytes(path)
      const trash = child.name.startsWith('.discard-') ? path : join(directory.path, `.discard-${randomUUID()}`)
      if (trash !== path) await rename(path, trash)
      await rm(trash, { recursive: true, force: true })
      const index = tier.invalid.indexOf(child.name)
      if (index !== -1) tier.invalid.splice(index, 1)
      process.stderr.write(`local-models: removed ${what}, ${child.name}, from ${tier.name} (${human(bytes)})\n`)
    } catch (error) {
      cacheDiagnostic(tier.name, error)
    } finally {
      for (const lease of leases) await lease.close()
    }
  }
}

async function verifyTier(tier: Tier): Promise<void> {
  if (tier.mount !== undefined && (await tier.identifyMount(tier.mount, tier.mountSpec)) !== tier.mountId) {
    throw new Error(`Cache mount changed at ${tier.mount}`)
  }
  if (await realpath(tier.pinnedStore.path) !== tier.storePath ||
    (tier.cacheDir !== undefined && await realpath(tier.cacheDir.path) !== tier.directory)) {
    throw new Error(`Cache path changed at ${tier.directory}`)
  }
}

function copyName(model: { readonly alias: string; readonly key: string }): string {
  return `${model.alias}-${model.key}`
}

function modelPath(copy: Copy): string {
  return join(copy.path, 'model')
}

async function treeBytes(path: string): Promise<number> {
  const info = await stat(path)
  if (info.isFile()) {
    await access(path, constants.R_OK)
    return info.size
  }
  if (!info.isDirectory()) throw new Error(`Unexpected file type at ${path}`)
  let bytes = 0
  for (const child of await children(path)) bytes += await treeBytes(join(path, child.name))
  return bytes
}

async function inventory(path: string, base = path): Promise<Record<string, number>> {
  const files: [string, number][] = []
  for (const child of await children(path)) {
    const target = join(path, child.name)
    if (child.isDirectory()) files.push(...Object.entries(await inventory(target, base)))
    else if (child.isFile()) {
      await access(target, constants.R_OK)
      files.push([relative(base, target), (await stat(target)).size])
    }
    else throw new Error(`Unexpected cache file type at ${target}`)
  }
  return Object.fromEntries(files)
}

async function command(program: string, argv: readonly string[], fd: number, capture: 'output' | 'diagnostic'): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(program, argv, { stdio: ['ignore', capture === 'output' ? 'pipe' : 2, 'inherit', fd] })
    let output = ''
    child.stdout?.setEncoding('utf8').on('data', (data: string) => { output += data })
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0) accept(output)
      else reject(new Error(`${program} exited with status ${String(code)}`))
    })
  })
}

async function legacyBytes(tier: Tier, fd: number): Promise<number> {
  let bytes = 0
  const { dev } = await stat(tier.directory, { bigint: true })
  const paths = [join(tier.storePath, 'huggingface'), join(tier.storePath, 'files'), ...(tier.legacyPaths ?? [])]
  for (const path of paths) {
    const info = await statIfPresent(path, { follow: false })
    if (!info?.isDirectory() || info.dev !== dev) continue
    const output = await command('du', ['-sB1', '--', path], fd, 'output')
    bytes += z.coerce.number().int().nonnegative().parse(output.split('\t')[0])
  }
  return bytes
}

interface Admission {
  readonly view: View
  readonly bytes: number
  readonly from: string
  readonly verifySource: () => Promise<void>
}

type AdmissionResult = { readonly copy: Copy } | { readonly refusal: string }

interface Context extends Lookup {
  readonly fd: number
  readonly views: ReadonlyMap<string, View>
  readonly usage: ReadonlyMap<string, Usage[string]>
  readonly now: number
  readonly requested: ReadonlySet<string>
  readonly manual: boolean
  // Aliases queued jobs hold; publication checks the holds again before removing anything.
  readonly held: ReadonlySet<string>
  // Staging for a queued job leaves other recently staged copies alone; a real load follows plain LRU.
  readonly protectFresh?: boolean
}

// A copy staged for a queued job stays until that job has had time to load it.
export const freshCopyMs = 6 * 60 * 60 * 1000
// Loads, halving weekly, at which a model earns a copy on the install SSD.
const installScore = 1.5

function evictionOrder(tier: Tier, model: Admission, context: Context): Copy[] {
  const compare = byUse(context.usage, context.now)
  return [...tier.copies.values()].sort((a, b) => compare(a.alias, b.alias)).filter(copy => {
    if (context.requested.has(copy.alias) || context.held.has(copy.alias)) return false
    const current = context.views.get(copy.alias)
    const pinned = current?.kind === 'catalog' ? current.entry.cachePinned === true : copy.pinned
    if (pinned) return false
    if (tier.name === 'scratch' && context.install?.copies.has(copyName(copy))) return false
    const superseded = current === undefined ? !copy.generated : current.key !== copy.key
    if (context.manual || superseded) return true
    // An install copy always keeps its scratch backing copy, so evicting it only demotes the model.
    if (context.protectFresh === true && tier.name === 'scratch' && context.now - (copy.placed ?? 0) < freshCopyMs) return false
    return compare(model.view.alias, copy.alias) > 0
  })
}

async function residualBytes(path: string): Promise<number> {
  const info = await statIfPresent(path, { follow: false })
  if (info === undefined) return 0
  if (!info.isDirectory()) return Number(info.size)
  let bytes = 0
  for (const child of await children(path)) bytes += await residualBytes(join(path, child.name))
  return bytes
}

async function requiredEviction(tier: Tier, admission: {
  readonly model: Admission; readonly directory: PinnedDirectory; readonly fd: number
}): Promise<number> {
  const { model, directory, fd } = admission
  const used = [...tier.copies.values()].reduce((total, copy) => total + copy.bytes, 0)
  let residue = 0
  // Whatever tidyTier couldn't remove still uses budget.
  for (const child of await children(directory.path)) {
    if (child.name.startsWith('.') || tier.invalid.includes(child.name)) residue += await residualBytes(join(directory.path, child.name))
  }
  return used + residue + await legacyBytes(tier, fd) + model.bytes - tier.maxBytes
}

async function unpublishCopy(tier: Tier, copy: Copy, context: Context): Promise<void> {
  const name = copyName(copy)
  const alias = join(context.root, 'by-name', copy.alias)
  if (await symlinkTarget(alias) === modelPath(copy)) {
    const fallback = tier.name === 'install' ? context.scratch?.copies.get(name) : undefined
    const previous = await symlinkTarget(join(sourceAliases(context.root), copy.alias))
    if (fallback !== undefined) {
      await link(modelPath(fallback), alias)
    } else if (previous !== undefined) {
      await link(previous, alias)
    } else {
      await rm(alias, { force: true })
    }
  }
  tier.copies.delete(name)
}

async function prepareCacheDirectory(tier: Tier): Promise<PinnedDirectory> {
  await verifyTier(tier)
  tier.cacheDir ??= await tier.pinnedStore.directory('tier-cache', 'create')
  return tier.cacheDir
}

function admissionLimit(tier: Tier, bytes: number): string | undefined {
  if (bytes >= tier.modelBelowBytes)
    return `models must be under ${human(tier.modelBelowBytes)} (${tier.modelBelowBytes} bytes), this model is ${human(bytes)} (${bytes} bytes)`
  if (bytes > tier.maxBytes) return `the model exceeds the ${human(tier.maxBytes)} tier capacity`
  return undefined
}

async function requireVacantDestination(tier: Tier, view: ViewIdentity, directory = tier.cacheDir): Promise<void> {
  const name = copyName(view)
  if (directory !== undefined && await statIfPresent(join(directory.path, name), { follow: false }))
    throw new Error(`An existing cache entry requires inspection at ${join(tier.directory, name)}`)
}

function evictionPath(directory: PinnedDirectory, copy: Copy): string {
  return join(directory.path, basename(copy.path), 'model')
}

async function planEviction(tier: Tier, model: Admission, context: Context, options: {
  readonly directory: PinnedDirectory
  readonly needed: number
  readonly leases: Map<string, FileHandle>
}): Promise<Copy[] | undefined> {
  const { directory, leases } = options
  let remaining = options.needed
  if (remaining <= 0) return []
  const candidates = evictionOrder(tier, model, context)
  const active = await cachePathsInUse(candidates.map(copy => evictionPath(directory, copy)))
  const victims: Copy[] = []
  for (const copy of candidates) {
    if (active.has(evictionPath(directory, copy))) continue
    if (!leases.has(copy.alias)) {
      const handle = await lockFile(loadLock(context.root, copy.alias), 'try-exclusive')
      if (handle === undefined) continue
      leases.set(copy.alias, handle)
    }
    const marker = join(directory.path, copyName(copy), copyMarker)
    const copyLease = await tryLockExisting(marker, 'try-exclusive')
    if (copyLease === undefined) continue
    leases.set(marker, copyLease)
    victims.push(copy)
    remaining -= copy.bytes
    if (remaining <= 0) return victims
  }
  return undefined
}

async function stagingSpace(tier: Tier, directory: PinnedDirectory, bytes: number): Promise<string | undefined> {
  const { bavail, bsize } = await statfs(directory.path, { bigint: true })
  if (bavail * bsize >= BigInt(bytes + tier.freeBytes)) return undefined
  return `insufficient free disk space to stage ${human(bytes)} and preserve the ${human(tier.freeBytes)} reserve`
}

async function admit(
  tier: Tier, model: Admission, context: Context, materializeSource?: () => Promise<Admission>,
): Promise<AdmissionResult> {
  const limit = admissionLimit(tier, model.bytes)
  if (limit !== undefined) return { refusal: limit }
  const directory = await prepareCacheDirectory(tier)
  await tidyTier(context.root, tier, directory)
  await requireVacantDestination(tier, model.view, directory)
  const space = await stagingSpace(tier, directory, model.bytes)
  if (space !== undefined) return { refusal: space }
  const needed = await requiredEviction(tier, { model, directory, fd: context.fd })
  const leases = new Map<string, FileHandle>()
  try {
    const victims = await planEviction(tier, model, context, { directory, needed, leases })
    if (victims === undefined) return { refusal: 'insufficient cache capacity after accounting for staging residue and protected copies' }
    const input = materializeSource === undefined ? model : await materializeSource()
    if (materializeSource !== undefined) {
      await verifyTier(tier)
      await requireVacantDestination(tier, model.view, directory)
      const remaining = await stagingSpace(tier, directory, input.bytes)
      if (remaining !== undefined) return { refusal: remaining }
    }
    return await stage(tier, input, context, { directory, victims })
  } finally {
    for (const lease of leases.values()) await lease.close()
  }
}

async function stage(tier: Tier, model: Admission, context: Context, options: {
  readonly directory: PinnedDirectory
  readonly victims: readonly Copy[]
}): Promise<AdmissionResult> {
  const { view, bytes, from, verifySource } = model
  const { directory, victims } = options
  const staging = await mkdtemp(join(directory.path, '.stage-'))
  try {
    process.stderr.write(`local-models: caching ${view.alias} on ${tier.name} (${human(bytes)})\n`)
    const marker: StagingMarker = { alias: view.alias, key: view.key, bytes, started: Date.now() }
    await atomicJson(join(staging, stagingMarker), marker)
    const stopProgress = reportStaging(view.alias, tier.name, { path: staging, marker })
    try {
      await command('rsync', ['-aL', '--partial', '--fsync', '--timeout=120', '--', `${from}/`, join(staging, 'model')], context.fd, 'diagnostic')
    } finally {
      stopProgress()
    }
    const files = await inventory(join(staging, 'model'))
    if (Object.values(files).reduce((total, size) => total + size, 0) !== bytes)
      throw new Error(`Incomplete staging copy for ${view.alias}`)
    const manifest = {
      alias: view.alias, key: view.key, bytes,
      pinned: view.kind === 'catalog' && (view.entry.cachePinned ?? false),
      generated: view.kind === 'generated',
      inventory: files,
    }
    await atomicJson(join(staging, copyMarker), manifest)
    await verifySource()
    await verifyTier(tier)
    if (tier.name === 'install' && context.scratch !== undefined) await verifyTier(context.scratch)
    await verifySource()
    const name = copyName(manifest)
    const path = join(tier.directory, name)
    if ((await cachePathsInUse(victims.map(copy => evictionPath(directory, copy)))).size > 0) {
      return { refusal: 'an eviction candidate is still mapped or open' }
    }
    await requireVacantDestination(tier, view, directory)
    const published = await unlessHeld(context.root, victims.map(copy => copy.alias), async () => {
      await publishCopy(staging, join(directory.path, name), victims, { tier, directory, context })
      return true
    })
    if (published === undefined) return { refusal: 'an eviction candidate is now held for a queued job' }
    await rm(join(directory.path, name, stagingMarker), { force: true })
    const copy = { ...manifest, path, placed: Date.now() }
    tier.copies.set(name, copy)
    return { copy }
  } finally {
    await rm(staging, { force: true, recursive: true })
  }
}

async function publishCopy(staging: string, output: string, victims: readonly Copy[], options: {
  readonly tier: Tier
  readonly directory: PinnedDirectory
  readonly context: Context
}): Promise<void> {
  const { tier, directory, context } = options
  const discarded = new Map<Copy, string>()
  try {
    for (const copy of victims) {
      const trash = join(directory.path, `.discard-${randomUUID()}`)
      await rename(join(directory.path, basename(copy.path)), trash)
      discarded.set(copy, trash)
    }
    await rename(staging, output)
  } catch (error) {
    for (const [copy, trash] of discarded) await rename(trash, join(directory.path, basename(copy.path)))
    throw error
  }
  for (const [copy, trash] of discarded) {
    await unpublishCopy(tier, copy, context).catch((error: unknown) => cacheDiagnostic(tier.name, error))
    await rm(trash, { recursive: true }).catch((error: unknown) => cacheDiagnostic(tier.name, error))
  }
}

async function source(view: View, root: string, catalog: Catalog, identifyMount: IdentifyMount): Promise<Admission> {
  const from = view.path
  const name = (view.kind === 'catalog' ? view.entry.store : undefined) ?? catalog.defaultStore ?? ''
  const store = catalog.stores?.[name]
  const mounted = catalog.mountedStores?.includes(name)
  const expected = catalog.storeMounts?.[name]
  const identify = async (): Promise<string | undefined> => {
    if (store === undefined || (identifyMount === mountIdentity && expected === undefined)) return undefined
    return identifyMount(store, expected)
  }
  const identity = mounted ? await identify().catch(() => undefined) : undefined
  const verifySource = async (): Promise<void> => {
    if (!mounted) return
    try {
      if (store !== undefined && identity !== undefined && (await identify()) === identity) {
        await statfs(store)
        return
      }
    } catch (cause) {
      throw new Error(`Media store ${store ?? ''} is unavailable for ${view.alias}`, { cause })
    }
    throw new Error(`Media store ${store ?? ''} is unavailable for ${view.alias}`)
  }
  await verifySource()
  if (view.kind === 'generated') {
    if (!(await statIfPresent(from))?.isDirectory()) {
      throw new Error(`Generated model assets are missing under ${from}`)
    }
    return { view, from, verifySource, bytes: await treeBytes(from) }
  }
  if (await symlinkTarget(join(sourceAliases(root), view.alias)) !== from) {
    throw new Error(`Model ${view.alias} is missing from media. Check local-models status on the host.`)
  }
  for (const file of view.entry.files) {
    const path = join(from, file.target)
    const info = await stat(path)
    if (!info.isFile() || (!isPackaged(file) && info.size !== file.size)) {
      throw new Error(`Missing or incomplete model file ${path}`)
    }
  }
  return { view, from, verifySource, bytes: await treeBytes(from) }
}

async function completeCopy(copy: Copy, view: View): Promise<boolean> {
  const path = modelPath(copy)
  if (!(await statIfPresent(path, { follow: false }))?.isDirectory()) return false
  const files = await inventory(path)
  if (copy.inventory !== undefined &&
    Object.entries(copy.inventory).some(([file, size]) => !Object.hasOwn(files, file) || files[file] !== size)) return false
  if (Object.values(files).reduce((bytes, size) => bytes + size, 0) !== copy.bytes) return false
  return view.kind !== 'catalog' || view.entry.files.every(file =>
    Object.hasOwn(files, file.target) && (isPackaged(file) || files[file.target] === file.size))
}

async function cacheHit(tier: Tier | undefined, view: View): Promise<Copy | undefined> {
  const copy = tier?.copies.get(copyName(view))
  if (tier === undefined || copy === undefined) return undefined
  try {
    await verifyTier(tier)
    return await completeCopy(copy, view) ? copy : undefined
  } catch (error) {
    cacheDiagnostic(tier.name, error)
    return undefined
  }
}

async function optionalAdmission(tier: Tier, input: Admission, context: Context): Promise<Copy | undefined> {
  try {
    const result = await admit(tier, input, context)
    return 'copy' in result ? result.copy : undefined
  } catch (error) {
    cacheDiagnostic(tier.name, error)
    return undefined
  }
}

function cachedSource(view: View, copy: Copy, tier: Tier): Admission {
  return { view, bytes: copy.bytes, from: modelPath(copy), verifySource: async () => verifyTier(tier) }
}

type AvailableModel = { readonly kind: 'install'; readonly copy: Copy }
  | { readonly kind: 'scratch'; readonly copy: Copy }
  | { readonly kind: 'media' | 'stream'; readonly input: Admission }

async function availableModel(view: View, options: Lookup): Promise<AvailableModel> {
  if (view.kind === 'catalog' && view.entry.cacheTier === 'media')
    return { kind: 'stream', input: await source(view, options.root, options.catalog, options.identifyMount) }
  const fast = await cacheHit(options.install, view)
  if (fast !== undefined) return { kind: 'install', copy: fast }
  const warm = await cacheHit(options.scratch, view)
  if (warm !== undefined) return { kind: 'scratch', copy: warm }
  return { kind: 'media', input: await source(view, options.root, options.catalog, options.identifyMount) }
}

interface Lookup {
  readonly root: string
  readonly catalog: Catalog
  readonly identifyMount: IdentifyMount
  readonly scratch: Tier | undefined
  readonly install: Tier | undefined
}

async function selectPath(view: View, resolved: AvailableModel, context: Context): Promise<string> {
  const { scratch, install } = context
  if (resolved.kind === 'install') {
    if (await cacheHit(install, view)) return modelPath(resolved.copy)
    const alternate = await availableModel(view, { ...context, install: undefined })
    return selectPath(view, alternate, { ...context, install: undefined })
  }
  if (resolved.kind === 'scratch') {
    const warm = resolved.copy
    // The scratch copy backs the install copy and is reserved until demotion.
    const eligible = view.kind === 'catalog' && view.entry.cacheTier !== 'scratch'
      && scoreAt(context.usage.get(view.alias), context.now) >= installScore
    const promoted = eligible && install !== undefined && scratch !== undefined
      ? await optionalAdmission(install, cachedSource(view, warm, scratch), context)
      : undefined
    if (promoted !== undefined) return modelPath(promoted)
    if (await cacheHit(scratch, view)) return modelPath(warm)
    return (await source(view, context.root, context.catalog, context.identifyMount)).from
  }
  const { input } = resolved
  const copy = scratch === undefined || resolved.kind === 'stream' ? undefined : await optionalAdmission(scratch, input, context)
  if (copy !== undefined) return modelPath(copy)
  await input.verifySource()
  return input.from
}

async function withLookup<T>(options: Omit<Lookup, 'scratch' | 'install'>, operation: (lookup: Lookup) => Promise<T> | T): Promise<T> {
  const { catalog, identifyMount } = options
  const configs = catalog.cacheTiers
  if (configs === undefined) throw new Error('No cache tiers configured')
  const scratch = await readTier(configs.scratch, 'scratch', catalog, identifyMount)
  const install = await readTier(configs.install, 'install', catalog, identifyMount)
  try {
    return await operation({ ...options, scratch, install })
  } finally {
    for (const tier of [install, scratch]) {
      await tier?.cacheDir?.close()
      await tier?.pinnedStore.close()
    }
  }
}

function generateView(catalog: Catalog, path: string): GeneratedView {
  return { kind: 'generated', alias: generatedPackAlias(catalog, path), key: basename(path), path }
}

interface RequestedModels {
  readonly aliases: readonly string[]
  readonly generated?: string
}

function selectViews(root: string, catalog: Catalog, selection: RequestedModels): {
  readonly views: ReadonlyMap<string, View>
  readonly requested: readonly View[]
} {
  const current = viewOrder(root, validate(catalog))
  const views = new Map<string, View>(current)
  const requested: View[] = selection.aliases.map(alias => catalogView(current, alias))
  if (selection.generated !== undefined) {
    const generated = generateView(catalog, selection.generated)
    if (views.has(generated.alias)) throw new Error(`Already a catalog alias: ${generated.alias}`)
    views.set(generated.alias, generated)
    requested.push(generated)
  }
  return { views, requested }
}

function catalogView(views: ReadonlyMap<string, CatalogView>, alias: string): CatalogView {
  const view = views.get(alias)
  if (view === undefined || (view.entry.unresolved ?? '') !== '') {
    throw new Error(`Model ${alias} has no usable catalog entry`)
  }
  return view
}

function requireTier(lookup: Lookup, name: CacheTierName): Tier {
  const tier = lookup[name]
  if (tier === undefined) {
    const config = lookup.catalog.cacheTiers?.[name]
    const path = config === undefined ? undefined : config.mount ?? lookup.catalog.stores?.[config.store]
    throw new Error(`the ${name} cache is unavailable${path === undefined ? '' : `, check ${path}`}`)
  }
  return tier
}

async function requireAdmission(
  tier: Tier, input: Admission, context: Context, materializeSource?: () => Promise<Admission>,
): Promise<Copy> {
  const result = await admit(tier, input, context, materializeSource)
  if ('refusal' in result) throw new Error(`${tier.name} cache refused placement, ${result.refusal}`)
  return result.copy
}

export async function cacheModel(
  root: string, catalog: Catalog, alias: string, name: CacheTierName, options: {
    readonly manual?: boolean
    // Aliases queued jobs are waiting on, which this placement must not evict.
    readonly keep?: ReadonlySet<string>
  } = {},
): Promise<string> {
  const { manual = true, keep = new Set<string>() } = options
  const views = viewOrder(root, validate(catalog))
  const view = catalogView(views, alias)
  if (view.entry.cacheTier === 'media') throw new Error(`Model ${alias} loads from media only`)
  if (name === 'install' && view.entry.cacheTier === 'scratch') {
    throw new Error(`Model ${alias} is restricted to the scratch cache. Use local-models cache ${alias} --tier scratch.`)
  }
  try {
    return await withLock(tierLock(root), async fd => withLookup({ root, catalog, identifyMount: mountIdentity }, async lookup => {
      const target = requireTier(lookup, name)
      const hit = await cacheHit(target, view)
      if (hit !== undefined) return modelPath(hit)
      if (target.cacheDir !== undefined) await tidyTier(root, target, target.cacheDir)
      await requireVacantDestination(target, view)

      // Install copies retain a complete scratch backing copy for demotion.
      const scratch = requireTier(lookup, 'scratch')
      const warm = name === 'install' ? await cacheHit(scratch, view) : undefined
      const input = warm === undefined ? await source(view, root, catalog, mountIdentity) : cachedSource(view, warm, scratch)
      const usage = await readUsage(join(root, '.state', 'tier-usage.json'))
      const now = Date.now()
      const held = new Set((await heldUntil(root, now)).keys())
      const context = { ...lookup, fd, views, usage, now, held, requested: new Set([alias, ...keep]), manual, protectFresh: !manual }
      // Check install admission before a cold fill can transfer any canonical bytes.
      const materializeSource = name === 'install' && warm === undefined ? async () =>
        cachedSource(view, await requireAdmission(scratch, input, context), scratch) : undefined
      const copy = await requireAdmission(target, input, context, materializeSource)
      return modelPath(copy)
    }))
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`Cannot cache ${alias} on ${name}: ${detail}`, { cause })
  }
}

interface SelectOptions {
  readonly wait?: boolean
}

export async function selectModels(
  root: string, catalog: Catalog, selection: RequestedModels, identifyMount?: IdentifyMount,
): Promise<Selection>
export async function selectModels(
  root: string, catalog: Catalog, selection: RequestedModels, identifyMount: IdentifyMount, options: SelectOptions,
): Promise<Selection | undefined>
export async function selectModels(
  root: string, catalog: Catalog, selection: RequestedModels, identifyMount: IdentifyMount = mountIdentity,
  options: SelectOptions = {},
): Promise<Selection | undefined> {
  const { wait = true } = options
  const { views, requested } = selectViews(root, catalog, selection)
  const leases: FileHandle[] = []
  const lock = await lockFile(tierLock(root), wait ? 'exclusive' : 'try-exclusive')
  if (lock === undefined) {
    if (wait) throw new Error(`Cannot acquire ${tierLock(root)}`)
    return undefined
  }
  const fd = lock.fd
  try {
    const paths = await withLookup({ root, catalog, identifyMount }, async lookup => {
      // Before this load takes its own alias leases, which would keep a broken entry at its own name in place.
      for (const tier of [lookup.install, lookup.scratch]) {
        if (tier?.cacheDir !== undefined) await tidyTier(root, tier, tier.cacheDir)
      }
      const inputs = new Map<View, AvailableModel>()
      for (const view of requested) {
        inputs.set(view, await availableModel(view, lookup))
        const lease = await lockFile(loadLock(root, view.alias), 'shared')
        if (lease === undefined) throw new Error(`Cannot acquire model lease for ${view.alias}`)
        leases.push(lease)
      }
      const usagePath = join(root, '.state', 'tier-usage.json')
      const usage = await readUsage(usagePath)
      const now = Date.now()
      const held = new Set((await heldUntil(root, now)).keys())
      const context = { ...lookup, fd, views, usage, now, held, manual: false, requested: new Set(requested.map(view => view.alias)) }
      const selected = new Map<string, string>()
      for (const [view, input] of inputs) {
        usage.set(view.alias, { score: scoreAt(usage.get(view.alias), now) + 1, lastLoad: now })
        const path = await selectPath(view, input, context)
        if (view.kind === 'catalog') await updateAlias(root, view.alias, path)
        selected.set(view.alias, path)
      }
      await atomicJson(usagePath, Object.fromEntries(usage)).catch(stateDiagnostic)
      return selected
    })
    return { paths, leases }
  } catch (error) {
    for (const lease of leases) await lease.close()
    throw error
  } finally {
    await lock.close()
  }
}

export async function recordLoads(root: string, catalog: Catalog, loads: ReadonlyMap<string, number>, now = Date.now()): Promise<void> {
  const known = viewOrder(root, validate(catalog))
  const counted = [...loads].filter(([alias]) => known.has(alias))
  if (counted.length === 0) return
  await withLock(tierLock(root), async () => {
    const usagePath = join(root, '.state', 'tier-usage.json')
    const usage = await readUsage(usagePath)
    for (const [alias, count] of counted) usage.set(alias, { score: scoreAt(usage.get(alias), now) + count, lastLoad: now })
    await atomicJson(usagePath, Object.fromEntries(usage))
  })
}

// Leases complete copies without the tier lock while another process holds it for a long copy.
export async function leaseCachedModels(
  root: string, catalog: Catalog, selection: RequestedModels, identifyMount: IdentifyMount = mountIdentity,
): Promise<Selection> {
  const { requested } = selectViews(root, catalog, selection)
  return withLookup({ root, catalog, identifyMount }, async lookup => {
    const paths = new Map<string, string>()
    const leases: FileHandle[] = []
    try {
      for (const view of requested) {
        let chosen: { path: string; lease: FileHandle } | undefined
        for (const tier of [lookup.install, lookup.scratch]) {
          if (tier === undefined || !sandboxTierAllows(tier.name, view)) continue
          chosen = await leaseSandboxCopy(tier.directory, view).catch((error: unknown) => {
            cacheDiagnostic(tier.name, error)
            return undefined
          })
          if (chosen !== undefined) break
        }
        if (chosen !== undefined) leases.push(chosen.lease)
        paths.set(view.alias, chosen?.path ?? (await source(view, root, catalog, identifyMount)).from)
      }
      return { paths, leases }
    } catch (error) {
      for (const lease of leases) await lease.close()
      throw error
    }
  })
}

// What a copy of the view holds, as rsync -L copies it: its files, prepared references and every view it links.
// Only the catalog and local files are read, so sizing never waits on media.
export async function viewBytes(root: string, catalog: Catalog, alias: string): Promise<number> {
  const views = viewOrder(root, validate(catalog))
  const size = async (name: string): Promise<number> => {
    const view = views.get(name)
    if (view === undefined) throw new Error(`Missing view for ${name}`)
    const { entry } = view
    let bytes = 0
    for (const file of entry.files) bytes += isPackaged(file) ? Number((await statIfPresent(file.storePath))?.size ?? 0) : file.size
    const preparation = entry.referencePreparation
    for (const output of preparation === undefined ? [] : [preparation.audio, preparation.textFile]) {
      bytes += Number((await statIfPresent(join(view.path, output)))?.size ?? 0)
    }
    for (const dependency of Object.values(entry.views ?? {})) bytes += await size(dependency)
    return bytes
  }
  return size(alias)
}

export function viewKeys(root: string, catalog: Catalog, aliases: readonly string[]): ReadonlyMap<string, string> {
  const { requested } = selectViews(root, catalog, { aliases })
  return new Map(requested.map(view => [view.alias, view.key]))
}

const sandboxTierOrder = ['install', 'scratch'] as const

export function tierDirectories(catalog: Catalog): ReadonlyMap<string, string> {
  const directories = new Map<string, string>()
  for (const name of sandboxTierOrder) {
    const tier = sandboxTier(catalog, name)
    if (tier !== undefined) directories.set(name, tier.directory)
  }
  return directories
}

async function copyIdleSince(copy: Copy, current: View | undefined, usage: ReadonlyMap<string, Usage[string]>): Promise<number> {
  const placed = (await statIfPresent(join(copy.path, copyMarker), { follow: false }))?.mtimeMs ?? 0
  const loaded = current?.key === copy.key ? usage.get(copy.alias)?.lastLoad ?? 0 : 0
  return Math.max(Number(placed), loaded)
}

// Takes both leases and re-checks for open or mapped files before removing a copy; false leaves it in place.
async function evictCopy(tier: Tier, directory: PinnedDirectory, copy: Copy, context: Context, options: {
  readonly authorize?: () => Promise<boolean>
  readonly preview?: boolean
} = {}): Promise<boolean> {
  const leases: FileHandle[] = []
  try {
    if ((await cachePathsInUse([evictionPath(directory, copy)])).size > 0) return false
    const aliasLease = await lockFile(loadLock(context.root, copy.alias), 'try-exclusive')
    if (aliasLease === undefined) return false
    leases.push(aliasLease)
    const copyLease = await tryLockExisting(join(directory.path, copyName(copy), copyMarker), 'try-exclusive')
    if (copyLease === undefined) return false
    leases.push(copyLease)
    if (options.authorize !== undefined && !(await options.authorize())) return false
    // A loader may have opened or mapped the copy between the first check and the leases.
    if ((await cachePathsInUse([evictionPath(directory, copy)])).size > 0) return false
    await verifyTier(tier)
    const trash = join(directory.path, `.discard-${randomUUID()}`)
    const removed = await unlessHeld(context.root, [copy.alias], async () => {
      if (!options.preview) await rename(join(directory.path, basename(copy.path)), trash)
      return true
    })
    if (removed === undefined) return false
    if (options.preview) return true
    await unpublishCopy(tier, copy, context).catch((error: unknown) => { cacheDiagnostic(tier.name, error) })
    await rm(trash, { recursive: true }).catch((error: unknown) => { cacheDiagnostic(tier.name, error) })
    return true
  } catch (error) {
    cacheDiagnostic(tier.name, error)
    return false
  } finally {
    for (const lease of leases) await lease.close()
  }
}

function evictable(tier: Tier, copy: Copy, context: Context, keep: ReadonlySet<string>): boolean {
  const current = context.views.get(copy.alias)
  const pinned = current?.kind === 'catalog' ? current.entry.cachePinned === true : copy.pinned
  return !pinned && !keep.has(copy.alias) && !context.held.has(copy.alias) && !(tier.name === 'scratch' && context.install?.copies.has(copyName(copy)))
}

// Removes unpinned copies nobody loaded for idleDays, install first so their scratch backing copies follow.
export async function evictIdle(root: string, catalog: Catalog, idleDays: number, options: {
  readonly now?: number
  readonly identifyMount?: IdentifyMount
  readonly log?: (message: string) => void
  readonly keep?: ReadonlySet<string>
} = {}): Promise<string[]> {
  const { now = Date.now(), identifyMount = mountIdentity, log = (message: string) => { process.stderr.write(`${message}\n`) } } = options
  const keep = options.keep ?? new Set<string>()
  const views: ReadonlyMap<string, View> = viewOrder(root, validate(catalog))
  const idleMs = idleDays * 24 * 60 * 60 * 1000
  return withLock(tierLock(root), async fd => withLookup({ root, catalog, identifyMount }, async lookup => {
    const usage = await readUsage(join(root, '.state', 'tier-usage.json'))
    const held = new Set((await heldUntil(root, now)).keys())
    const context: Context = { ...lookup, fd, views, usage, now, held, requested: new Set(), manual: true }
    const evicted: string[] = []
    for (const tier of [lookup.install, lookup.scratch]) {
      const directory = tier?.cacheDir
      if (tier === undefined || directory === undefined) continue
      // Map iteration tolerates deleting the current entry, which is all unpublishCopy removes.
      for (const copy of tier.copies.values()) {
        if (!evictable(tier, copy, context, keep)) continue
        const idle = now - await copyIdleSince(copy, views.get(copy.alias), usage)
        if (idle < idleMs || !(await evictCopy(tier, directory, copy, context))) continue
        log(`local-models: evicted ${copy.alias} from ${tier.name} after ${Math.floor(idle / 86_400_000)} idle days (${human(copy.bytes)})`)
        evicted.push(`${tier.name}/${copyName(copy)}`)
      }
    }
    return evicted
  }))
}

async function hasArchivedCopy(root: string, media: string, copy: Copy): Promise<boolean> {
  if (copy.generated || copy.inventory === undefined) return false
  const view = join(root, 'views', copy.alias, copy.key)
  const files = Object.entries(copy.inventory)
  if (files.length === 0 || files.reduce((bytes, [, size]) => bytes + size, 0) !== copy.bytes) return false
  const current = await inventory(modelPath(copy))
  if (Object.keys(current).length !== files.length) return false
  for (const [file, size] of files) {
    if (!within(join(view, file), view) || current[file] !== size) return false
    const path = await realpath(join(view, file)).catch(() => undefined)
    if (path === undefined || !within(path, media)) return false
    const info = await statIfPresent(path)
    if (!info?.isFile() || info.size !== BigInt(size)) return false
  }
  return true
}

export async function retireSSD(root: string, catalog: Catalog, mode: RetirementMode, log: RetirementLog,
  identifyMount = mountIdentity): Promise<boolean> {
  const entries = validate(catalog)
  if ([...wantedAliases(entries)].some(alias => ssdRetirements.has(alias))) {
    log('retire-ssd: deploy the catalog with the retired aliases disabled first')
    return false
  }
  const store = catalog.defaultStore
  const media = store === undefined ? undefined : catalog.stores?.[store]
  const mountSpec = store === undefined ? undefined : catalog.storeMounts?.[store]
  const mediaIdentity = media === undefined ? undefined : await identifyMount(media, mountSpec)
  if (media === undefined || mediaIdentity === undefined) {
    throw new Error('The canonical media archive is unavailable')
  }
  return withLock(join(root, '.state', 'sync.lock'), async () =>
    withLock(tierLock(root), async fd => withLookup({ root, catalog, identifyMount }, async lookup => {
      if (mode === 'apply' && (lookup.install === undefined || lookup.scratch === undefined)) {
        log('retire-ssd: both SSD tiers must be available before applying cleanup')
        return false
      }
      const now = Date.now()
      const held = new Set((await heldUntil(root, now)).keys())
      const context: Context = {
        ...lookup, fd, views: viewOrder(root, entries), usage: new Map(), now, held, requested: new Set(), manual: true,
      }
      const retired = 'dory-1.0-4b'
      const references = legacyReferences([
        join(root, 'views'), join(root, 'by-name'), sourceAliases(root), join(root, 'huggingface'),
        ...(catalog.importCaches ?? []),
        ...[lookup.install, lookup.scratch].flatMap(tier =>
          tier === undefined ? [] : [join(tier.storePath, 'huggingface'), join(tier.storePath, 'files')],
        ),
      ])
      let selectorsBlocked = false
      let complete = true
      for (const name of ['install', 'scratch'] as const) {
        const tier = lookup[name]
        if (tier === undefined) {
          log(`retire-ssd: ${name} tier unavailable`)
          complete = false
          continue
        }
        log(`retire-ssd: inspecting ${tier.storePath}`)
        await verifyTier(tier)
        const directory = tier.cacheDir
        if (directory !== undefined) {
          for (const copy of tier.copies.values()) {
            if (!ssdRetirements.has(copy.alias)) continue
            const removed = evictable(tier, copy, context, new Set()) &&
              await evictCopy(tier, directory, copy, context, {
                authorize: async () => await hasArchivedCopy(root, media, copy) &&
                  await identifyMount(media, mountSpec) === mediaIdentity,
                preview: mode === 'preview',
              })
            if (!removed) {
              log(`retire-ssd: deferred ${copy.path} (held, leased, pinned, or archive unavailable)`)
              if (copy.alias === retired) selectorsBlocked = true
              complete = false
              continue
            }
            if (mode === 'preview') tier.copies.delete(copyName(copy))
            log(`retire-ssd: ${mode === 'apply' ? 'removed' : 'would remove'} ${copy.path} (${human(copy.bytes)})`)
          }
        }
        for (const [alias, repository] of ssdRetirements) {
          if (held.has(alias)) {
            log(`retire-ssd: deferred ${alias} legacy snapshots (queued job)`)
            complete = false
            continue
          }
          const lease = await lockFile(loadLock(root, alias), 'try-exclusive')
          if (lease === undefined) {
            log(`retire-ssd: deferred ${alias} legacy snapshots (active lease)`)
            complete = false
            continue
          }
          try {
            const done = await unlessHeld(root, [alias], () => retireLegacySnapshots({
              store: tier.pinnedStore, media, repository, catalog, mode, log, references,
              verifyArchive: async () => {
                await verifyTier(tier)
                return await identifyMount(media, mountSpec) === mediaIdentity
              },
            }))
            if (done !== true) complete = false
          } finally {
            await lease.close()
          }
        }
      }
      if (selectorsBlocked) return false
      const lease = await lockFile(loadLock(root, retired), 'try-exclusive')
      if (lease === undefined) {
        log(`retire-ssd: deferred ${retired} selectors (active lease)`)
        return false
      }
      try {
        const cleared = await unlessHeld(root, [retired], async () => {
          for (const dir of ['by-name', 'source-by-name']) {
            const selector = join(root, dir, retired)
            const target = await symlinkTarget(selector)
            if (target === undefined || !within(target, join(root, 'views', retired))) continue
            if (mode === 'apply') await rm(selector)
            log(`retire-ssd: ${mode === 'apply' ? 'removed' : 'would remove'} selector ${selector}`)
          }
          return true
        })
        if (!cleared) log(`retire-ssd: deferred ${retired} selectors (queued job)`)
        return complete && cleared === true
      } finally {
        await lease.close()
      }
    })),
  )
}

function stateDiagnostic(error: unknown): void {
  process.stderr.write(`local-models: optional cache state update failed: ${String(error)}\n`)
}

async function updateAlias(root: string, alias: string, path: string): Promise<void> {
  try {
    const destination = join(root, 'by-name', alias)
    if (await symlinkTarget(destination) !== path) await link(path, destination)
  } catch (error) {
    stateDiagnostic(error)
  }
}

async function readUsage(path: string): Promise<Map<string, Usage[string]>> {
  try {
    return new Map(Object.entries(await statIfPresent(path) ? usageSchema.parse(await readJson(path)) : {}))
  } catch (error) {
    stateDiagnostic(error)
    return new Map()
  }
}

export async function probeModels(root: string, catalog: Catalog, selection: RequestedModels): Promise<ReadonlyMap<string, string>> {
  const { requested } = selectViews(root, catalog, selection)
  return withLookup({ root, catalog, identifyMount: mountIdentity }, async lookup => {
    const paths = new Map<string, string>()
    for (const view of requested) {
      const model = await availableModel(view, lookup)
      paths.set(view.alias, 'input' in model ? model.input.from : modelPath(model.copy))
    }
    return paths
  })
}

interface SandboxTier {
  readonly mount: string
  readonly directory: string
}

function sandboxTier(catalog: Catalog, name: CacheTierName): SandboxTier | undefined {
  const config = catalog.cacheTiers?.[name]
  const store = config === undefined ? undefined : catalog.stores?.[config.store]
  if (store === undefined) return undefined
  const directory = join(store, 'tier-cache')
  return { mount: name === 'scratch' ? directory : store, directory }
}

export type SandboxStoreIdentities = Readonly<Partial<Record<CacheTierName, string | undefined>>>

interface SandboxStore {
  readonly name: CacheTierName
  readonly path: string
  readonly identity: string
}

export async function sandboxStores(catalog: Catalog): Promise<SandboxStore[]> {
  const stores: SandboxStore[] = []
  for (const name of sandboxTierOrder) {
    const config = catalog.cacheTiers?.[name]
    const tier = sandboxTier(catalog, name)
    if (tier === undefined || config === undefined) continue
    const store = name === 'scratch' ? dirname(tier.directory) : tier.mount
    try {
      const anchor = await pinTierStore(store, config, mountIdentity)
      let cache: PinnedDirectory | undefined
      try {
        if (name === 'scratch') cache = await anchor.directory('tier-cache', 'read')
        const pinned = (cache ?? anchor).path
        const [held, current] = await Promise.all([statIfPresent(pinned), statIfPresent(tier.mount)])
        if (held !== undefined && current?.dev === held.dev && current.ino === held.ino &&
          await realpath(pinned) === tier.mount) {
          stores.push({ name, path: tier.mount, identity: `${held.dev}:${held.ino}` })
        }
      } finally {
        await cache?.close()
        await anchor.close()
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT', 'ENOTDIR')) cacheDiagnostic(name, error)
    }
  }
  return stores
}

async function leaseSandboxCopy(directory: string, view: View): Promise<{ path: string; lease: FileHandle } | undefined> {
  const path = join(directory, copyName(view))
  if (!(await statIfPresent(path, { follow: false }))?.isDirectory()) return undefined
  const marker = join(path, copyMarker)
  const lease = await tryLockExisting(marker, 'try-shared')
  if (lease === undefined) return undefined
  let selected = false
  try {
    const held = await lease.stat({ bigint: true })
    const current = await statIfPresent(marker, { follow: false })
    // A copy can be removed or replaced between opening its manifest and taking the lock.
    if (!held.isFile() || current?.ino !== held.ino || current.dev !== held.dev) return undefined
    const manifest = copySchema.parse(JSON.parse(await lease.readFile('utf8')))
    if (manifest.key !== view.key || manifest.alias !== view.alias ||
      manifest.generated !== (view.kind === 'generated')) return undefined
    const copy = { ...manifest, path }
    if (!(await completeCopy(copy, view))) return undefined
    selected = true
    return { path: modelPath(copy), lease }
  } finally {
    if (!selected) await lease.close()
  }
}

async function mountedSandboxTiers(
  catalog: Catalog, identifyMount: IdentifyMount, stores: SandboxStoreIdentities,
): Promise<ReadonlyMap<CacheTierName, SandboxTier>> {
  const tiers = new Map<CacheTierName, SandboxTier>()
  for (const name of sandboxTierOrder) {
    const tier = sandboxTier(catalog, name)
    const expected = stores[name]
    if (tier === undefined || expected === undefined) continue
    const identity = await identifyMount(tier.mount).catch(() => undefined)
    // Mount IDs are namespace-local. The bind retains the source device and inode.
    if (!identity?.startsWith(`${expected}:`)) continue
    if (await realpath(tier.directory).catch(() => undefined) === tier.directory) tiers.set(name, tier)
  }
  return tiers
}

async function sandboxCopy(tiers: ReadonlyMap<CacheTierName, SandboxTier>, view: View) {
  for (const [name, { directory }] of tiers) {
    if (!sandboxTierAllows(name, view)) continue
    const selected = await leaseSandboxCopy(directory, view).catch((error: unknown) => {
      cacheDiagnostic(name, error)
      return undefined
    })
    if (selected !== undefined) return selected
  }
  return undefined
}

function sandboxTierAllows(name: CacheTierName, view: View): boolean {
  const policy = view.kind === 'catalog' ? view.entry.cacheTier : 'scratch'
  return policy !== 'media' && (policy !== 'scratch' || name === 'scratch')
}

export async function sandboxModels(
  root: string, catalog: Catalog, selection: RequestedModels,
  options: { readonly identifyMount?: IdentifyMount; readonly stores: SandboxStoreIdentities },
): Promise<Selection> {
  const { identifyMount = mountIdentity, stores } = options
  const { requested } = selectViews(root, catalog, selection)
  const tiers = await mountedSandboxTiers(catalog, identifyMount, stores)
  const paths = new Map<string, string>()
  const leases: FileHandle[] = []
  try {
    for (const view of requested) {
      const copy = await sandboxCopy(tiers, view)
      if (copy !== undefined) leases.push(copy.lease)
      paths.set(view.alias, copy?.path ?? (await source(view, root, catalog, identifyMount)).from)
    }
    return { paths, leases }
  } catch (error) {
    for (const lease of leases) await lease.close()
    throw error
  }
}

// Removes leftovers from interrupted copies and evictions, and entries without a valid manifest.
export async function tidyTiers(root: string, catalog: Catalog, identifyMount: IdentifyMount = mountIdentity): Promise<void> {
  await withLock(tierLock(root), async () => withLookup({ root, catalog, identifyMount }, async lookup => {
    for (const tier of [lookup.install, lookup.scratch]) {
      if (tier?.cacheDir !== undefined) await tidyTier(root, tier, tier.cacheDir)
    }
  }))
}

function installEligible(catalog: Catalog, alias: string, bytes: number): boolean {
  const entry = catalog.entries[alias]
  const install = catalog.cacheTiers?.install
  return entry !== undefined && install !== undefined && entry.cacheTier !== 'scratch' && entry.cacheTier !== 'media'
    && bytes < install.modelBelowBytes
}

// Models used often enough for the install SSD that only have a scratch copy.
export async function promotionCandidates(root: string, catalog: Catalog, options: {
  readonly now?: number
  readonly identifyMount?: IdentifyMount
} = {}): Promise<{ readonly alias: string; readonly bytes: number }[]> {
  const { now = Date.now(), identifyMount = mountIdentity } = options
  const usage = await readUsage(join(root, '.state', 'tier-usage.json'))
  const views = viewOrder(root, validate(catalog))
  return withLookup({ root, catalog, identifyMount }, lookup => {
    const candidates: Copy[] = []
    for (const copy of lookup.scratch?.copies.values() ?? []) {
      if (views.get(copy.alias)?.key !== copy.key || lookup.install?.copies.has(copyName(copy))) continue
      if (!installEligible(catalog, copy.alias, copy.bytes) || scoreAt(usage.get(copy.alias), now) < installScore) continue
      candidates.push(copy)
    }
    const compare = byUse(usage, now)
    return candidates.sort((a, b) => compare(b.alias, a.alias)).map(({ alias, bytes }) => ({ alias, bytes }))
  })
}

const promotionsSchema = z.array(z.object({ at: z.number(), bytes: z.number().nonnegative() }))
const dayMs = 24 * 60 * 60 * 1000

// Promotions rewrite the install SSD, so however scores rose, a day's promotions copy a quarter of it,
// or one model of the largest size it takes.
function promotionBudget(catalog: Catalog): number {
  const install = catalog.cacheTiers?.install
  return install === undefined ? 0 : Math.max(install.maxBytes / 4, install.modelBelowBytes)
}

// Tidies both tiers, evicts idle copies, then promotes models whose use earns them the install SSD.
export async function rebalance(root: string, catalog: Catalog, options: {
  readonly idleDays?: number | undefined
  readonly keep?: ReadonlySet<string>
  readonly log?: (message: string) => void
} = {}): Promise<void> {
  const { idleDays, keep = new Set<string>(), log = (message: string) => { process.stderr.write(`${message}\n`) } } = options
  await tidyTiers(root, catalog)
  if (idleDays !== undefined) await evictIdle(root, catalog, idleDays, { log, keep })
  // Its own lock, since each promotion takes the tier and holds locks; concurrent rebalances share one budget.
  await withLock(join(root, '.state', 'promotions.lock'), async () => { await promote(root, catalog, { keep, log }) })
}

async function promote(root: string, catalog: Catalog, options: {
  readonly keep: ReadonlySet<string>
  readonly log: (message: string) => void
}): Promise<void> {
  const { keep, log } = options
  const now = Date.now()
  const promotionsPath = join(root, '.state', 'promotions.json')
  const parsed = promotionsSchema.safeParse(await readJson(promotionsPath).catch(() => []))
  const promotions = (parsed.success ? parsed.data : []).filter(promotion => now - promotion.at < dayMs)
  let left = promotionBudget(catalog) - promotions.reduce((total, promotion) => total + promotion.bytes, 0)
  for (const { alias, bytes } of await promotionCandidates(root, catalog)) {
    if (bytes > left) {
      log(`local-models: ${alias} waits for install promotion until today's ${human(promotionBudget(catalog))} budget frees up`)
      continue
    }
    try {
      log(`local-models: promoted ${alias} to install at ${await cacheModel(root, catalog, alias, 'install', { manual: false, keep })}`)
      left -= bytes
      promotions.push({ at: Date.now(), bytes })
      await atomicJson(promotionsPath, promotions).catch(stateDiagnostic)
    } catch (error) {
      log(error instanceof Error ? error.message : String(error))
    }
  }
}

export interface TierReport {
  readonly tier: CacheTierName
  readonly directory: string
  readonly maxBytes: number
  readonly usedBytes: number
  readonly leftoverBytes: number
  readonly leftovers: readonly string[]
  readonly copies: readonly {
    readonly alias: string
    readonly bytes: number
    readonly why: string
  }[]
}

function copyReason(tier: Tier, copy: Copy, context: {
  readonly lookup: Lookup
  readonly views: ReadonlyMap<string, View>
  readonly usage: ReadonlyMap<string, Usage[string]>
  readonly now: number
  readonly idleDays: number | undefined
  readonly inUse: boolean
  readonly holds: ReadonlyMap<string, number>
}): string {
  const { lookup, views, usage, now, idleDays, inUse, holds } = context
  const current = views.get(copy.alias)
  const load = usage.get(copy.alias)
  const score = scoreAt(load, now)
  const until = holds.get(copy.alias)
  const reasons = [
    ...inUse ? ['open by a running job'] : [],
    ...until === undefined ? [] : [`held for a queued job for ${duration(until - now)}`],
  ]
  if (current === undefined ? !copy.generated : current.key !== copy.key) reasons.push('superseded; evicted first when space is needed')
  if (current?.kind === 'catalog' ? current.entry.cachePinned === true : copy.pinned) reasons.push('pinned')
  if (tier.name === 'scratch' && lookup.install?.copies.has(copyName(copy))) reasons.push('backs the install copy')
  const placed = copy.placed ?? 0
  if ((load?.lastLoad ?? 0) < placed && now - placed < freshCopyMs) reasons.push(`staged ${duration(now - placed)} ago for a queued job`)
  reasons.push(load === undefined ? 'never loaded' : `score ${score.toFixed(1)}, last loaded ${duration(now - load.lastLoad)} ago`)
  if (tier.name === 'scratch' && installEligible(lookup.catalog, copy.alias, copy.bytes) && score >= installScore &&
    !lookup.install?.copies.has(copyName(copy))) reasons.push('promotes to install at the next rebalance')
  if (idleDays !== undefined) reasons.push(idleReason(idleDays, now - Math.max(placed, load?.lastLoad ?? 0)))
  return reasons.join('; ')
}

function idleReason(idleDays: number, idle: number): string {
  const left = idleDays * 86_400_000 - idle
  return left > 0 ? `evicted if unused for ${duration(left)}` : 'idle; evicted at the next rebalance'
}

// What each tier holds and why, read without the tier lock so it never waits on a copy.
export async function tierReport(root: string, catalog: Catalog, options: {
  readonly now?: number
  readonly idleDays?: number | undefined
  readonly identifyMount?: IdentifyMount
} = {}): Promise<TierReport[]> {
  const { now = Date.now(), idleDays, identifyMount = mountIdentity } = options
  const usage = await readUsage(join(root, '.state', 'tier-usage.json'))
  const holds = await heldUntil(root, now)
  const views: ReadonlyMap<string, View> = viewOrder(root, validate(catalog))
  return withLookup({ root, catalog, identifyMount }, async lookup => {
    const reports: TierReport[] = []
    for (const tier of [lookup.install, lookup.scratch]) {
      if (tier === undefined) continue
      const { cacheDir } = tier
      const leftovers: string[] = []
      let leftoverBytes = 0
      for (const child of cacheDir === undefined ? [] : await children(cacheDir.path)) {
        if (!child.name.startsWith('.') && !tier.invalid.includes(child.name)) continue
        leftovers.push(child.name)
        leftoverBytes += await residualBytes(join(cacheDir?.path ?? tier.directory, child.name))
      }
      const copies = [...tier.copies.values()].sort((a, b) => a.alias.localeCompare(b.alias))
      const paths = cacheDir === undefined ? new Map<Copy, string>() : new Map(copies.map(copy => [copy, evictionPath(cacheDir, copy)]))
      const active = await cachePathsInUse([...paths.values()])
      reports.push({
        tier: tier.name, directory: tier.directory, maxBytes: tier.maxBytes, leftoverBytes, leftovers,
        usedBytes: copies.reduce((total, copy) => total + copy.bytes, 0),
        copies: copies.map(copy => ({
          alias: copy.alias, bytes: copy.bytes,
          why: copyReason(tier, copy, { lookup, views, usage, now, idleDays, holds, inUse: active.has(paths.get(copy) ?? '') }),
        })),
      })
    }
    return reports
  })
}
