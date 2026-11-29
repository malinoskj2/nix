import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readlink, rename, rm, stat, statfs } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'

import { aliasName, isPackaged, validate, viewIdentity } from './catalog.ts'
import type { Catalog, Entry, TierConfig } from './catalog.ts'
import { cacheFilesInUse } from './prune.ts'
import { atomicJson, children, hasCode, link, lockFile, mountIdentity, readJson, statIfPresent, withLock } from './storage.ts'
import { byUse, scoreAt, usageSchema } from './tier-policy.ts'
import type { Usage } from './tier-policy.ts'
import { human } from './transfer.ts'

const viewKey = z.string().regex(/^[a-f0-9]{64}$/u)
const copySchema = z.object({
  alias: aliasName,
  key: viewKey,
  bytes: z.number().int().nonnegative(),
  pinned: z.boolean(),
  generated: z.boolean().default(false),
})
type Manifest = z.infer<typeof copySchema>
type IdentifyMount = typeof mountIdentity
interface Copy extends Manifest {
  readonly path: string
}
interface Tier extends TierConfig {
  readonly name: 'external' | 'install'
  readonly directory: string
  readonly storePath: string
  readonly mountId: string | undefined
  readonly identifyMount: IdentifyMount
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

export function sourceUseLock(root: string): string {
  return join(root, '.state', 'source-use.lock')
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
    if (!previous?.endsWith(`/tier-cache/${alias}-${key}/model`) || !(await statIfPresent(previous))) {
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
  const mountId = config.mount === undefined ? undefined : await identifyMount(config.mount)
  if (config.mount !== undefined && mountId === undefined) return undefined
  const directory = join(storePath, 'tier-cache')
  const copies = new Map<string, Copy>()
  for (const entry of await children(directory)) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const path = join(directory, entry.name)
    const manifest = copySchema.parse(await readJson(join(path, 'manifest.json')))
    if (entry.name !== copyName(manifest)) throw new Error(`Invalid cache manifest at ${path}`)
    if (!(await statIfPresent(join(path, 'model'), { follow: false }))?.isDirectory()) {
      throw new Error(`Incomplete published cache directory ${path}`)
    }
    copies.set(entry.name, { ...manifest, path })
  }
  return { ...config, name, storePath, mountId, directory, copies, identifyMount }
}

async function verifyTier(tier: Tier): Promise<void> {
  if (tier.mount !== undefined && (await tier.identifyMount(tier.mount)) !== tier.mountId) {
    throw new Error(`Cache mount changed at ${tier.mount}`)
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
  if (info.isFile()) return info.size
  if (!info.isDirectory()) throw new Error(`Unexpected file type at ${path}`)
  let bytes = 0
  for (const child of await children(path)) bytes += await treeBytes(join(path, child.name))
  return bytes
}

async function command(program: string, argv: readonly string[], fd: number, capture: 'output' | 'inherit'): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(program, argv, { stdio: ['ignore', capture === 'output' ? 'pipe' : 'inherit', 'inherit', fd] })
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

interface Context {
  readonly fd: number
  readonly root: string
  readonly views: ReadonlyMap<string, View>
  readonly usage: ReadonlyMap<string, Usage[string]>
  readonly now: number
  readonly install: Tier | undefined
  readonly external: Tier | undefined
}

function evictionOrder(tier: Tier, model: Admission, context: Context): Copy[] {
  const compare = byUse(context.usage, context.now)
  return [...tier.copies.values()].sort((a, b) => compare(a.alias, b.alias)).filter(copy => {
    const current = context.views.get(copy.alias)
    const pinned = current?.kind === 'catalog' ? current.entry.cachePinned === true : copy.pinned
    if (pinned) return false
    if (tier.name === 'external' && context.install?.copies.has(copyName(copy))) return false
    const superseded = current === undefined ? !copy.generated : current.key !== copy.key
    return superseded || compare(model.view.alias, copy.alias) > 0
  })
}

async function requiredEviction(tier: Tier, model: Admission, context: Context): Promise<number> {
  const used = [...tier.copies.values()].reduce((total, copy) => total + copy.bytes, 0)
  return used + await legacyBytes(tier, context.fd) + model.bytes - tier.maxBytes
}

async function removeCopy(tier: Tier, copy: Copy, context: Context): Promise<void> {
  const name = copyName(copy)
  await verifyTier(tier)
  const alias = join(context.root, 'by-name', copy.alias)
  if (await symlinkTarget(alias) === modelPath(copy)) {
    const fallback = tier.name === 'install' ? context.external?.copies.get(name) : undefined
    const previous = await symlinkTarget(join(sourceAliases(context.root), copy.alias))
    if (fallback !== undefined) {
      await link(modelPath(fallback), alias)
    } else if (previous !== undefined) {
      await link(previous, alias)
    } else {
      await rm(alias, { force: true })
    }
  }
  const discarded = join(tier.directory, `.discard-${randomUUID()}`)
  await rename(copy.path, discarded)
  tier.copies.delete(name)
  await rm(discarded, { recursive: true })
}

async function prepareCacheDirectory(tier: Tier): Promise<void> {
  await verifyTier(tier)
  await mkdir(tier.directory, { recursive: true })
  for (const child of await children(tier.directory)) {
    if (child.isDirectory() && (child.name.startsWith('.stage-') || child.name.startsWith('.discard-'))) {
      await rm(join(tier.directory, child.name), { recursive: true })
    }
  }
}

async function admit(tier: Tier, model: Admission, context: Context): Promise<Copy | undefined> {
  if (model.bytes >= tier.modelBelowBytes) return undefined
  await prepareCacheDirectory(tier)
  const { bavail, bsize } = await statfs(tier.directory, { bigint: true })
  if (bavail * bsize < BigInt(model.bytes + tier.freeBytes)) return undefined
  let needed = await requiredEviction(tier, model, context)
  const victims: Copy[] = []
  const leases = new Map<string, FileHandle>()
  try {
    for (const copy of evictionOrder(tier, model, context)) {
      if (needed <= 0) break
      if (!leases.has(copy.alias)) {
        const handle = await lockFile(loadLock(context.root, copy.alias), 'try-exclusive')
        if (handle === undefined) continue
        leases.set(copy.alias, handle)
      }
      victims.push(copy)
      needed -= copy.bytes
    }
    if (needed > 0) return undefined
    return await stage(tier, model, context, victims)
  } finally {
    for (const lease of leases.values()) await lease.close()
  }
}

async function stage(tier: Tier, model: Admission, context: Context, victims: readonly Copy[]): Promise<Copy | undefined> {
  const { view, bytes, from, verifySource } = model
  const staging = await mkdtemp(join(tier.directory, '.stage-'))
  try {
    process.stderr.write(`local-models: caching ${view.alias} on ${tier.name} (${human(bytes)})\n`)
    await command('rsync', ['-aL', '--partial', '--fsync', '--timeout=120', '--', `${from}/`, join(staging, 'model')], context.fd, 'inherit')
    if (await treeBytes(join(staging, 'model')) !== bytes) throw new Error(`Incomplete staging copy for ${view.alias}`)
    const manifest = {
      alias: view.alias, key: view.key, bytes,
      pinned: view.kind === 'catalog' && (view.entry.cachePinned ?? false),
      generated: view.kind === 'generated',
    }
    await atomicJson(join(staging, 'manifest.json'), manifest)
    await verifySource()
    await verifyTier(tier)
    if (context.external !== undefined) await verifyTier(context.external)
    if (await cacheFilesInUse(victims.map(modelPath))) return undefined
    await verifySource()
    for (const copy of victims) await removeCopy(tier, copy, context)
    const name = copyName(manifest)
    const path = join(tier.directory, name)
    await rename(staging, path)
    const copy = { ...manifest, path }
    tier.copies.set(name, copy)
    return copy
  } finally {
    await verifyTier(tier)
    await rm(staging, { force: true, recursive: true })
  }
}

async function source(view: View, root: string, catalog: Catalog, identifyMount: IdentifyMount): Promise<Admission> {
  const from = view.path
  const name = (view.kind === 'catalog' ? view.entry.store : undefined) ?? catalog.defaultStore ?? ''
  const store = catalog.stores?.[name]
  const mounted = catalog.mountedStores?.includes(name)
  const identity = mounted && store !== undefined ? await identifyMount(store) : undefined
  const verifySource = async (): Promise<void> => {
    if (!mounted) return
    try {
      if (store !== undefined && identity !== undefined && (await identifyMount(store)) === identity) {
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

async function selectPath(view: View, input: Admission | undefined, context: Context): Promise<string> {
  const { external, install } = context
  const name = copyName(view)
  const fast = install?.copies.get(name)
  if (fast !== undefined) return modelPath(fast)

  const warm = external?.copies.get(name)
  if (warm !== undefined) {
    // The external copy backs the install copy and is reserved until demotion.
    const eligible = view.kind === 'catalog' && view.entry.cacheTier !== 'external'
      && scoreAt(context.usage.get(view.alias), context.now) >= 1.5
    const promoted = eligible && install !== undefined && external !== undefined
      ? await admit(install, { view, from: modelPath(warm), bytes: warm.bytes, verifySource: async () => verifyTier(external) }, context)
      : undefined
    return modelPath(promoted ?? warm)
  }
  if (input === undefined) throw new Error(`No readable source for ${view.alias}`)
  const copy = external === undefined ? undefined : await admit(external, input, context)
  if (copy !== undefined) return modelPath(copy)
  await input.verifySource()
  return input.from
}

function generateView(catalog: Catalog, path: string): GeneratedView {
  const media = catalog.stores?.[catalog.defaultStore ?? '']
  const alias = aliasName.parse(basename(dirname(path)))
  const key = viewKey.parse(basename(path))
  if (media === undefined || path !== join(media, 'generated', 'strata', alias, key) ||
      catalog.entries[alias]?.cacheTier !== 'external') {
    throw new Error('Expected a versioned Strata pack in the media model store')
  }
  return { kind: 'generated', alias: `strata-pack-${alias}`, key, path }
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
  const requested: View[] = selection.aliases.map(alias => {
    const view = current.get(alias)
    if (view === undefined || (view.entry.unresolved ?? '') !== '') {
      throw new Error(`Model ${alias} has no usable catalog entry`)
    }
    return view
  })
  if (selection.generated !== undefined) {
    const generated = generateView(catalog, selection.generated)
    if (views.has(generated.alias)) throw new Error(`Already a catalog alias: ${generated.alias}`)
    views.set(generated.alias, generated)
    requested.push(generated)
  }
  return { views, requested }
}

export async function selectModels(
  root: string, catalog: Catalog, selection: RequestedModels, identifyMount: IdentifyMount = mountIdentity,
): Promise<Selection> {
  if (catalog.cacheTiers === undefined) throw new Error('No cache tiers configured')
  const { views, requested } = selectViews(root, catalog, selection)
  const configs = catalog.cacheTiers
  const leases: FileHandle[] = []
  try {
    const paths = await withLock(tierLock(root), async fd => {
      const external = await readTier(configs.external, 'external', catalog, identifyMount)
      const install = await readTier(configs.install, 'install', catalog, identifyMount)
      const inputs = new Map<string, Admission>()
      for (const view of requested) {
        const name = copyName(view)
        if (!install?.copies.has(name) && !external?.copies.has(name)) {
          inputs.set(view.alias, await source(view, root, catalog, identifyMount))
        }
      }
      const usagePath = join(root, '.state', 'tier-usage.json')
      const usage = new Map(Object.entries(await statIfPresent(usagePath)
        ? usageSchema.parse(await readJson(usagePath))
        : {}))
      const now = Date.now()
      const context = { root, fd, views, usage, now, install, external }
      const selected = new Map<string, string>()
      let streams = false
      for (const view of requested) {
        usage.set(view.alias, { score: scoreAt(usage.get(view.alias), now) + 1, lastLoad: now })
        const path = await selectPath(view, inputs.get(view.alias), context)
        streams ||= path === view.path
        const lease = await lockFile(loadLock(root, view.alias), 'shared')
        if (lease === undefined) throw new Error(`Cannot acquire model lease for ${view.alias}`)
        leases.push(lease)
        const alias = join(root, 'by-name', view.alias)
        if (view.kind === 'catalog' && (await symlinkTarget(alias)) !== path) await link(path, alias)
        selected.set(view.alias, path)
      }
      if (streams) {
        const sourceLease = await lockFile(sourceUseLock(root), 'shared')
        if (sourceLease === undefined) throw new Error('Cannot acquire model source lease')
        leases.push(sourceLease)
      }
      await atomicJson(usagePath, Object.fromEntries(usage))
      return selected
    })
    return { paths, leases }
  } catch (error) {
    for (const lease of leases) await lease.close()
    throw error
  }
}

export async function streamModels(root: string, catalog: Catalog, selection: RequestedModels): Promise<Selection> {
  const { requested } = selectViews(root, catalog, selection)
  const paths = new Map<string, string>()
  for (const view of requested) paths.set(view.alias, (await source(view, root, catalog, mountIdentity)).from)
  return { paths, leases: [] }
}
