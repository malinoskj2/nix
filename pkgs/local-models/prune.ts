import { createReadStream } from 'node:fs'
import type { Dirent } from 'node:fs'
import { readdir, readlink, rmdir, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'

import { destination, mediaDestination } from './cache.ts'
import type { Cache } from './cache.ts'
import { digestOf, isPackaged, isStandalone, repoFolder } from './catalog.ts'
import type { Entry } from './catalog.ts'
import { atomicJson, children, errorName, hasCode, norm, readJson, statIfPresent, within } from './storage.ts'
import type { Stores } from './storage.ts'
import { human } from './transfer.ts'

const digested = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

type Log = (message: string) => void

interface Pruning {
  readonly root: string
  readonly sourceAliases?: string
  readonly entries: ReadonlyMap<string, Entry>
  readonly wanted: ReadonlySet<string>
  readonly stores: Stores
  readonly cache: Cache
  readonly log: Log
  readonly beforeRemoval?: () => Promise<void>
}

async function* filesBelow(directory: string): AsyncGenerator<string> {
  const stat = await statIfPresent(directory, { follow: false })
  if (!stat) return
  if (!stat.isDirectory()) {
    yield directory
    return
  }
  for (const node of await children(directory)) {
    if (node.isDirectory()) yield* filesBelow(join(directory, node.name))
    else yield join(directory, node.name)
  }
}

interface StoreCatalog {
  readonly revisions: Map<string, Set<string>>
  readonly digests: Set<string>
}

interface PruneItem {
  readonly path: string
  readonly reason: string
}

async function managedRepos(path: string, cache: Cache): Promise<Set<string>> {
  if (await statIfPresent(path)) {
    const schema = z.object({ repositories: z.array(z.string().regex(/^models--[\w.-]+$/u)) })
    return new Set(schema.parse(await readJson(path)).repositories)
  }
  const repos = new Set<string>()
  for (const stamp of cache.stamps.keys()) {
    const parts = stamp.split('/')
    const index = parts.indexOf('huggingface')
    if (index === -1) continue
    const folder = parts[index + 1]
    if (folder?.startsWith('models--')) repos.add(folder)
  }
  return repos
}

async function markLive(path: string, live: Set<string>, areas: readonly string[]): Promise<void> {
  path = await norm(path)
  while (!live.has(path)) {
    live.add(path)
    if (!areas.some((area) => within(path, area))) return
    const stat = await statIfPresent(path, { follow: false })
    if (stat?.isSymbolicLink()) {
      path = await norm(resolve(dirname(path), await readlink(path)))
    } else {
      if (stat?.isDirectory()) {
        for (const child of await children(path)) await markLive(join(path, child.name), live, areas)
      }
      return
    }
  }
}

async function managedChildren(path: string): Promise<Dirent[]> {
  return (await statIfPresent(path, { follow: false }))?.isDirectory() ? children(path) : []
}

async function* staleRevisionFiles(
  repository: string,
  revisions: ReadonlySet<string>,
): AsyncGenerator<PruneItem> {
  const snapshots = join(repository, 'snapshots')
  for (const revision of await managedChildren(snapshots)) {
    const reason = revisions.has(revision.name)
      ? 'file no longer in catalog'
      : `superseded revision ${revision.name.slice(0, 12)}`
    for await (const path of filesBelow(join(snapshots, revision.name))) {
      if (!basename(path).includes('.damaged-')) yield { path, reason }
    }
  }
  const blobs = join(repository, 'blobs')
  for (const blob of await managedChildren(blobs)) {
    if (digested.test(blob.name) && !blob.isDirectory()) {
      yield { path: join(blobs, blob.name), reason: 'blob no longer referenced' }
    }
  }
}

async function* staleModels(
  store: string,
  catalog: ReadonlyMap<string, StoreCatalog>,
  mountedNames: ReadonlyMap<string, string>,
  managed: ReadonlySet<string>,
): AsyncGenerator<PruneItem> {
  const local = catalog.get(store)
  function reasonWhenMoved(key: string, kind: 'revisions' | 'digests', fallback: string): string {
    for (const [other, name] of mountedNames) {
      if (other !== store && catalog.get(other)?.[kind].has(key)) return `entry moved to store ${name}`
    }
    return fallback
  }

  const hub = join(store, 'huggingface')
  for (const folder of await managedChildren(hub)) {
    const repo = folder.name
    if (!folder.isDirectory() || !managed.has(repo)) continue
    const repository = join(hub, repo)
    const revisions = local?.revisions.get(repo)
    if (revisions) yield* staleRevisionFiles(repository, revisions)
    else {
      const reason = reasonWhenMoved(repo, 'revisions', 'repository no longer in catalog')
      for await (const path of filesBelow(repository)) yield { path, reason }
    }
  }
  const standalone = join(store, 'files')
  for (const digest of await managedChildren(standalone)) {
    if (!digested.test(digest.name) || local?.digests.has(digest.name)) continue
    const reason = reasonWhenMoved(digest.name, 'digests', 'standalone file no longer in catalog')
    for await (const path of filesBelow(join(standalone, digest.name))) yield { path, reason }
  }
}

async function* staleAliases(aliases: readonly string[], options: Pruning): AsyncGenerator<PruneItem> {
  for (const directory of aliases) {
    for (const alias of await managedChildren(directory)) {
      if (!alias.isSymbolicLink() || options.wanted.has(alias.name)) continue
      yield {
        path: join(directory, alias.name),
        reason: options.entries.has(alias.name) ? 'alias disabled' : 'alias no longer in catalog',
      }
    }
  }
}

async function* staleViews(views: string, options: Pruning): AsyncGenerator<PruneItem> {
  for (const alias of await managedChildren(views)) {
    const enabled = options.wanted.has(alias.name)
    if (!alias.isDirectory() || (!enabled && options.entries.has(alias.name))) continue
    for (const view of await children(join(views, alias.name))) {
      yield {
        path: join(views, alias.name, view.name),
        reason: enabled ? 'superseded view' : 'alias no longer in catalog',
      }
    }
  }
}

async function mountedPruneStores({ stores, sourceAliases }: Pruning): Promise<Map<string, string>> {
  const paths = new Map<string, string>()
  for (const [name, path] of stores.paths) {
    // The previous local stores remain import sources until the media cutover is audited.
    if (sourceAliases !== undefined && name !== stores.defaultName) continue
    if (await stores.present(path)) paths.set(await norm(path), name)
  }
  return paths
}

interface StoreIndex {
  readonly stores: Stores
  readonly storeCatalog: Map<string, StoreCatalog>
  readonly live: Set<string>
  readonly areas: readonly string[]
  readonly managed: Set<string>
  readonly tiered: boolean
}

async function indexEntry(
  entry: Entry,
  { stores, storeCatalog, live, areas, managed, tiered }: StoreIndex,
): Promise<void> {
  const store = stores.path(entry.store ?? stores.defaultName)
  const normalized = await norm(store)
  let index = storeCatalog.get(normalized)
  if (!index) {
    index = { revisions: new Map(), digests: new Set() }
    storeCatalog.set(normalized, index)
  }
  for (const file of entry.files) {
    if (isPackaged(file)) {
      if (tiered) await markLive(mediaDestination(file, store), live, areas)
      continue
    }
    index.digests.add(digestOf(file))
    await markLive(destination(file, store), live, areas)
    if (isStandalone(file)) continue
    const repo = repoFolder(file)
    managed.add(repo)
    const revisions = index.revisions.get(repo) ?? new Set<string>()
    revisions.add(file.revision)
    index.revisions.set(repo, revisions)
  }
}

function isPinnedHubBlob(path: string, store: string, digests: ReadonlySet<string>): boolean {
  const name = /^models--[^/]+\/blobs\/([^/]+)$/u.exec(relative(join(store, 'huggingface'), path))?.[1]
  return name !== undefined && digests.has(name)
}

async function prunePlan(
  options: Pruning,
  managed: Set<string>,
): Promise<{
  readonly areas: readonly string[]
  readonly paths: ReadonlyMap<string, string>
  readonly storeCatalog: ReadonlyMap<string, StoreCatalog>
  readonly items: readonly PruneItem[]
}> {
  const { root, stores, entries, wanted } = options
  const paths = await mountedPruneStores(options)
  const storeCatalog = new Map<string, StoreCatalog>()
  const byName = await norm(join(root, 'by-name'))
  const sourceByName = options.sourceAliases === undefined ? byName : await norm(options.sourceAliases)
  const aliases = [...new Set([byName, sourceByName])]
  const views = await norm(join(root, 'views'))
  const areas = [
    ...aliases,
    views,
    ...[...paths.keys()].flatMap((path) => [join(path, 'huggingface'), join(path, 'files')]),
  ]
  const live = new Set<string>()
  for (const [alias, entry] of entries) {
    await markLive(join(wanted.has(alias) ? sourceByName : views, alias), live, areas)
    await indexEntry(entry, { stores, storeCatalog, live, areas, managed, tiered: options.sourceAliases !== undefined })
  }
  const pinnedDigests = new Set([...storeCatalog.values()].flatMap(({ digests }) => [...digests]))

  const items: PruneItem[] = []
  for await (const item of staleAliases(aliases, options)) items.push(item)
  for await (const item of staleViews(views, options)) items.push(item)
  for (const path of paths.keys()) {
    for await (const item of staleModels(path, storeCatalog, paths, managed)) {
      if (!isPinnedHubBlob(item.path, path, pinnedDigests)) items.push(item)
    }
  }
  return { areas, paths, storeCatalog, items: items.filter((item) => !live.has(item.path)) }
}

interface Removal {
  readonly item: PruneItem
  readonly bytes: number
  readonly files: readonly { path: string; key: string; inode: string }[]
}

async function describe(item: PruneItem): Promise<Removal> {
  let bytes = 0
  const files: { path: string; key: string; inode: string }[] = []
  for await (const path of filesBelow(item.path)) {
    const stat = await statIfPresent(path, { follow: false })
    if (!stat || stat.isSymbolicLink()) continue
    bytes += Number(stat.size)
    if (stat.isFile()) files.push({ path, key: `${stat.dev}:${stat.ino}`, inode: stat.ino.toString() })
  }
  return { item, bytes, files }
}

async function* openInodes(proc: string): AsyncGenerator<string> {
  try {
    for (const fd of await readdir(join(proc, 'fd'))) {
      const stat = await statIfPresent(join(proc, 'fd', fd))
      if (stat?.isFile()) yield `${stat.dev}:${stat.ino}`
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'EACCES', 'EPERM', 'ESRCH')) throw error
  }
}

async function* mappedInodes(proc: string): AsyncGenerator<string> {
  const input = createReadStream(join(proc, 'maps'))
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const inode = line.split(/\s+/u, 6)[4]
      if (inode !== undefined && inode !== '0') yield inode
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'EACCES', 'EPERM', 'ESRCH')) throw error
  } finally {
    lines.close()
    input.destroy()
  }
}

async function holders(removals: readonly Removal[]): Promise<Map<string, string>> {
  const keys = new Set(removals.flatMap((removal) => removal.files.map((file) => file.key)))
  const inodes = new Set(removals.flatMap((removal) => removal.files.map((file) => file.inode)))
  const matches = new Map<string, string>()
  if (!keys.size) return matches
  // Reading names avoids lstat of a process that may exit during enumeration.
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/u.test(pid)) continue
    const proc = join('/proc', pid)
    for await (const key of openInodes(proc)) {
      if (keys.has(key)) matches.set(key, pid)
    }
    // Treat matching mapped inodes on another device as in use too.
    for await (const inode of mappedInodes(proc)) {
      if (inodes.has(inode)) matches.set(inode, pid)
    }
  }
  return matches
}

export async function cachePathsInUse(paths: readonly string[]): Promise<ReadonlySet<string>> {
  const removals: Removal[] = []
  for (const path of paths) removals.push(await describe({ path, reason: 'cache eviction' }))
  const active = await holders(removals)
  return new Set(removals.filter(({ files }) =>
    files.some(({ key, inode }) => active.has(key) || active.has(inode))).map(({ item }) => item.path))
}

async function remove(path: string, areas: readonly string[], stores: Stores): Promise<void> {
  if ((await norm(path)) !== path) throw new Error('Prune target parent changed since planning')
  await stores.verifyRemoval(path)
  await rm(path, { recursive: true })
  let parent = dirname(path)
  while (areas.some((area) => parent !== area && within(parent, area))) {
    await stores.verifyRemoval(parent)
    try {
      await rmdir(parent)
    } catch (error) {
      if (hasCode(error, 'ENOTEMPTY', 'ENOENT', 'EEXIST')) break
      throw error
    }
    parent = dirname(parent)
  }
}

async function repoInUse(
  repo: string,
  paths: ReadonlyMap<string, string>,
  storeCatalog: ReadonlyMap<string, StoreCatalog>,
): Promise<boolean> {
  for (const store of paths.keys()) {
    if (storeCatalog.get(store)?.revisions.has(repo)) return true
    if (await statIfPresent(join(store, 'huggingface', repo), { follow: false })) return true
  }
  return false
}

interface RemovalContext {
  readonly removals: readonly Removal[]
  readonly matches: ReadonlyMap<string, string>
  readonly removePath: ((path: string) => Promise<void>) | undefined
  readonly log: Log
}

async function processRemovals({ removals, matches, removePath, log }: RemovalContext): Promise<{
  removed: ReadonlySet<string>
  freed: number
  count: number
  deferred: number
  failed: boolean
  verb: string
}> {
  const verb = removePath ? 'removed' : 'would remove'
  const removed = new Set<string>()
  let freed = 0
  let count = 0
  let deferred = 0
  let failed = false
  for (const {
    item: { path, reason },
    bytes,
    files,
  } of removals) {
    const pids = new Set(
      files.map((file) => matches.get(file.key) ?? matches.get(file.inode)).filter((pid) => pid !== undefined),
    )
    if (pids.size) {
      deferred++
      log(
        `prune: deferred ${path} (${human(bytes)}): open by pid ${[...pids].sort((a, b) => Number(a) - Number(b)).join(', ')}; retried next run`,
      )
      continue
    }
    if (removePath) {
      try {
        await removePath(path)
      } catch (error) {
        failed = true
        log(`prune: failed to remove ${path}: ${errorName(error)}`)
        continue
      }
    }
    removed.add(path)
    for (const file of files) removed.add(file.path)
    freed += bytes
    count++
    log(`prune: ${verb} ${path} (${human(bytes)}, ${bytes} bytes): ${reason}`)
  }
  return { removed, freed, count, deferred, failed, verb }
}

async function savePruneState(
  state: string,
  managed: Set<string>,
  options: {
    readonly failed: boolean
    readonly paths: ReadonlyMap<string, string>
    readonly storeCatalog: ReadonlyMap<string, StoreCatalog>
    readonly storeCount: number
    readonly cache: Cache
    readonly removed: ReadonlySet<string>
  },
): Promise<void> {
  const { failed, paths, storeCatalog, storeCount, cache, removed } = options
  if (paths.size === storeCount && !failed) {
    for (const repo of managed) {
      if (!(await repoInUse(repo, paths, storeCatalog))) managed.delete(repo)
    }
    await atomicJson(state, { repositories: [...managed].sort() })
  }
  const stampPaths = new Set<string>()
  for (const path of cache.stamps.keys()) {
    if (removed.has(await norm(path))) stampPaths.add(path)
  }
  await cache.forget(stampPaths)
}

export async function prune(options: Pruning, mode: 'dry-run' | 'apply'): Promise<boolean> {
  const { root, stores, cache, log, wanted } = options
  if (!wanted.size) {
    log('prune: refusing to prune: the catalog has no enabled entries')
    return false
  }
  const state = join(root, '.state', 'managed.json')
  const managed = await managedRepos(state, cache)
  const { paths, storeCatalog, areas, items } = await prunePlan(options, managed)
  const apply = mode === 'apply'
  const save = async (): Promise<void> => atomicJson(state, { repositories: [...managed].sort() })
  if (apply) await save()
  const removals: Removal[] = []
  for (const item of items) {
    if (!areas.some((area) => within(item.path, area)))
      throw new Error('Refusing to remove outside managed storage')
    removals.push(await describe(item))
  }
  const matches = await holders(removals)
  await options.beforeRemoval?.()

  const { removed, freed, count, deferred, failed, verb } = await processRemovals({
    removals,
    matches,
    removePath: apply ? async (path) => remove(path, areas, stores) : undefined,
    log,
  })

  const storeCount = options.sourceAliases === undefined ? new Set(stores.paths.values()).size : 1
  if (apply) await savePruneState(state, managed, { failed, paths, storeCatalog, storeCount, cache, removed })
  log(
    `prune: ${count} paths ${verb}, ${apply ? 'freed' : 'would free'} ${human(freed)} (${freed} bytes); ${deferred} deferred`,
  )
  return !failed
}
