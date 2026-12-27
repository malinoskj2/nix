import { randomUUID } from 'node:crypto'
import { readlink, realpath, rename, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { digestOf, isPackaged, isStandalone, repoFolder } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { cachePathsInUse } from './prune.ts'
import { children, statIfPresent, within } from './storage.ts'
import type { PinnedDirectory } from './storage.ts'
import { human } from './transfer.ts'

export const ssdRetirements = new Map<string, string>([
  ['vecshape', 'models--wushuang98--VecShape'],
  ['direct3d-v3-1.1', 'models--wushuang98--Direct3D-V3-1.1'],
  ['hunyuan3d-2', 'models--tencent--Hunyuan3D-2'],
  ['hunyuan3d-2mv', 'models--tencent--Hunyuan3D-2mv'],
  ['dory-1.0-4b', 'models--nvidia--NVIDIA-Nemotron-Labs-Dory1.0-4B-BF16'],
  ['wan2.1-flf2v', 'models--Wan-AI--Wan2.1-FLF2V-14B-720P-diffusers'],
  ['qwen3.8-27b', 'models--bartowski--Qwen3.8-27B-GGUF'],
  ['qwen3.8-27b-uncensored', 'models--orcarouter--Qwen3.8-27B-Uncensored-GGUF'],
  ['vfimamba', 'models--MCG-NJU--VFIMamba_ckpts'],
  ['ema-vfi', 'models--WAS--EMA-VFI'],
  ['gmfss-fortuna', 'models--x0unmaze--gmfss'],
])

const fortunaFiles = new Set(['union/feat.pkl', 'union/flownet.pkl', 'union/fusionnet.pkl', 'union/metric.pkl'])

const hubBlob = /^([a-f0-9]{40}|[a-f0-9]{64})$/u
const importedBlob = /^files\/([a-f0-9]{40}|[a-f0-9]{64})\/imported$/u

export type RetirementMode = 'preview' | 'apply'
export type RetirementLog = (message: string) => void

export function legacyReferences(areas: readonly string[]): () => Promise<ReadonlyMap<string, number>> {
  const counts = new Map<string, number>()
  async function scan(path: string): Promise<void> {
    const info = await statIfPresent(path, { follow: false })
    if (info?.isSymbolicLink()) {
      const target = resolve(dirname(path), await readlink(path))
      counts.set(target, (counts.get(target) ?? 0) + 1)
    } else if (info?.isDirectory()) {
      for (const child of await children(path)) {
        if (child.isDirectory() || child.isSymbolicLink()) await scan(join(path, child.name))
      }
    }
  }
  let pending: Promise<ReadonlyMap<string, number>> | undefined
  return () => pending ??= (async () => {
    for (const area of areas) await scan(area)
    return counts
  })()
}

async function snapshots(directory: PinnedDirectory, prefix = ''): Promise<string[]> {
  const paths: string[] = []
  for (const child of await children(directory.path)) {
    if (child.name.startsWith('.')) continue
    const path = join(prefix, child.name)
    if (!child.isDirectory()) {
      paths.push(path)
      continue
    }
    const nested = await directory.directory(child.name, 'read')
    try {
      paths.push(...await snapshots(nested, path))
    } finally {
      await nested.close()
    }
  }
  return paths
}

export async function retireLegacySnapshots(options: {
  readonly store: PinnedDirectory
  readonly media: string
  readonly repository: string
  readonly catalog: Catalog
  readonly mode: RetirementMode
  readonly log: RetirementLog
  readonly verifyArchive: () => Promise<boolean>
  readonly references: () => Promise<ReadonlyMap<string, number>>
}): Promise<boolean> {
  const { store, media, repository, catalog, mode, log, verifyArchive, references } = options
  const snapshotsPath = join('huggingface', repository, 'snapshots')
  if (!(await statIfPresent(join(store.path, snapshotsPath), { follow: false }))) return true
  const archive = join(media, snapshotsPath)
  const liveFiles = new Set(Object.values(catalog.entries).flatMap(entry => entry.files.flatMap(file =>
    !isPackaged(file) && !isStandalone(file) && repoFolder(file) === repository ? [join(file.revision, file.path)] : [],
  )))
  const directory = await store.directory(snapshotsPath, 'read')
  const storePath = await realpath(store.path)
  const activeDigests = new Set(Object.values(catalog.entries).flatMap(entry =>
    entry.files.filter(file => !isPackaged(file)).map(digestOf),
  ))
  try {
    let complete = true
    for (const relative of await snapshots(directory)) {
      const [revision] = relative.split('/')
      const filename = basename(relative)
      if (revision === undefined || !/^[a-f0-9]{40}$/u.test(revision) || liveFiles.has(relative)) continue
      if (repository === ssdRetirements.get('gmfss-fortuna') &&
        !fortunaFiles.has(relative.slice(revision.length + 1))) continue
      const parent = await directory.directory(dirname(relative), 'read')
      try {
        const source = join(parent.path, filename)
        const label = join(await realpath(parent.path), filename)
        const info = await statIfPresent(source, { follow: false })
        const archivePath = join(archive, relative)
        const backup = await realpath(archivePath).catch(() => undefined)
        const backupInfo = backup === undefined ? undefined : await statIfPresent(backup)
        if (info?.isSymbolicLink()) {
          const reason = await retireLinked({
            store, storePath, source, label, archivePath, archiveRepo: dirname(archive), backup, backupInfo, repository,
            activeDigests, references, mode, verifyArchive, log,
          })
          if (reason !== undefined) {
            log(`retire-ssd: deferred ${label} (${reason})`)
            complete = false
          }
          continue
        }
        const reason = !info?.isFile() ? 'source is not a regular file'
          : info.nlink !== 1n ? 'source has shared hard links'
          : backup === undefined ? 'archive file missing'
          : !within(backup, archive) ? 'archive resolves outside the repository snapshots'
          : !backupInfo?.isFile() || backupInfo.size !== info.size ? 'archive size or file type differs'
          : (await cachePathsInUse([source])).size ? 'source is open or mapped' : undefined
        if (reason !== undefined || info === undefined) {
          log(`retire-ssd: deferred ${label} (${reason})`)
          complete = false
          continue
        }
        if (mode === 'apply') {
          const current = await statIfPresent(source, { follow: false })
          if (current?.ino !== info.ino || current.ctimeNs !== info.ctimeNs ||
            (await cachePathsInUse([source])).size || !(await verifyArchive())) {
            log(`retire-ssd: deferred ${label} (archive mount or file changed, or in use)`)
            complete = false
            continue
          }
          await unlink(source)
        }
        log(`retire-ssd: ${mode === 'apply' ? 'removed' : 'would remove'} ${label} (${human(Number(info.size))})`)
      } finally {
        await parent.close()
      }
    }
    return complete
  } finally {
    await directory.close()
  }
}

async function retireLinked(options: {
  readonly store: PinnedDirectory
  readonly storePath: string
  readonly source: string
  readonly label: string
  readonly archivePath: string
  readonly archiveRepo: string
  readonly backup: string | undefined
  readonly backupInfo: Awaited<ReturnType<typeof statIfPresent>>
  readonly repository: string
  readonly activeDigests: ReadonlySet<string>
  readonly references: () => Promise<ReadonlyMap<string, number>>
  readonly mode: RetirementMode
  readonly verifyArchive: () => Promise<boolean>
  readonly log: RetirementLog
}): Promise<string | undefined> {
  const { store, storePath, source, label, archivePath, archiveRepo, backup, backupInfo, repository, activeDigests, references, mode, verifyArchive, log } = options
  const target = await readlink(source)
  const payload = resolve(dirname(label), target)
  const repo = join('huggingface', repository)
  const scope = within(payload, join(storePath, repo, 'blobs'))
    ? hubBlob.exec(relative(join(storePath, repo, 'blobs'), payload))
    : importedBlob.exec(relative(storePath, payload))
  const digest = scope?.[1]
  if (digest === undefined) return 'snapshot link targets an unmanaged payload'
  if (backup === undefined) return 'archive file missing'
  if (!within(backup, archiveRepo) || !backupInfo?.isFile()) return 'archive resolves outside its repository or is not a file'
  if (!(await statIfPresent(dirname(payload)))) return 'snapshot payload directory missing'
  const parent = await store.directory(dirname(relative(storePath, payload)), 'read')
  try {
    const path = join(parent.path, basename(payload))
    const info = await statIfPresent(path, { follow: false })
    if (info?.isSymbolicLink() && await readlink(path) === archivePath) return undefined
    if (!info?.isFile() || info.size !== backupInfo.size) return 'payload and archive size or file type differ'
    if (info.nlink !== 1n || activeDigests.has(digest) || (await references()).get(payload) !== 1) return 'payload is shared'
    if ((await cachePathsInUse([path])).size) return 'payload is open or mapped'
    if (!(await verifyArchive())) return 'archive mount changed'
    if (mode === 'apply') {
      const replacement = join(parent.path, `.retire-${randomUUID()}`)
      await symlink(archivePath, replacement)
      try {
        if (!(await verifyArchive()) || (await cachePathsInUse([path])).size) return 'archive mount changed or payload is in use'
        const archiveNow = await statIfPresent(archivePath)
        if (await readlink(source) !== target || await realpath(dirname(source)) !== dirname(label) ||
          await realpath(parent.path) !== dirname(payload) || archiveNow?.ino !== backupInfo.ino ||
          archiveNow.dev !== backupInfo.dev || archiveNow.ctimeNs !== backupInfo.ctimeNs)
          return 'snapshot or archive changed'
        const current = await statIfPresent(path, { follow: false })
        if (current?.ino !== info.ino || current.dev !== info.dev || current.ctimeNs !== info.ctimeNs)
          return 'payload changed'
        await rename(replacement, path)
      } finally {
        if (await statIfPresent(replacement, { follow: false })) await unlink(replacement)
      }
    }
    log(`retire-ssd: ${mode === 'apply' ? 'reclaimed' : 'would reclaim'} ${payload} (${human(Number(info.blocks * 512n))})`)
    return undefined
  } finally {
    await parent.close()
  }
}
