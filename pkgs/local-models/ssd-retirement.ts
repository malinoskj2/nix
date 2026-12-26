import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { isPackaged, isStandalone, repoFolder } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { cachePathsInUse } from './prune.ts'
import { children, PinnedDirectory, statIfPresent, within } from './storage.ts'
import { human } from './transfer.ts'

export const ssdRetirements = new Map<string, string>([
  ['dory-1.0-4b', 'models--nvidia--NVIDIA-Nemotron-Labs-Dory1.0-4B-BF16'],
  ['wan2.1-flf2v', 'models--Wan-AI--Wan2.1-FLF2V-14B-720P-diffusers'],
  ['qwen3.8-27b', 'models--bartowski--Qwen3.8-27B-GGUF'],
  ['qwen3.8-27b-uncensored', 'models--orcarouter--Qwen3.8-27B-Uncensored-GGUF'],
  ['vfimamba', 'models--MCG-NJU--VFIMamba_ckpts'],
  ['ema-vfi', 'models--WAS--EMA-VFI'],
  ['gmfss-fortuna', 'models--x0unmaze--gmfss'],
])

const fortunaFiles = new Set(['union/feat.pkl', 'union/flownet.pkl', 'union/fusionnet.pkl', 'union/metric.pkl'])

export type RetirementMode = 'preview' | 'apply'
export type RetirementLog = (message: string) => void

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  return hash.digest('hex')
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
}): Promise<boolean> {
  const { store, media, repository, catalog, mode, log, verifyArchive } = options
  const snapshotsPath = join('huggingface', repository, 'snapshots')
  if (!(await statIfPresent(join(store.path, snapshotsPath), { follow: false }))) return true
  const archive = join(media, snapshotsPath)
  const liveFiles = new Set(Object.values(catalog.entries).flatMap(entry => entry.files.flatMap(file =>
    !isPackaged(file) && !isStandalone(file) && repoFolder(file) === repository ? [join(file.revision, file.path)] : [],
  )))
  const directory = await store.directory(snapshotsPath, 'read')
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
        const backup = await realpath(join(archive, relative)).catch(() => undefined)
        const backupInfo = backup === undefined ? undefined : await statIfPresent(backup)
        if (!info?.isFile() || info.nlink !== 1n || backup === undefined || !within(backup, archive) ||
          !backupInfo?.isFile() || backupInfo.size !== info.size || (await cachePathsInUse([source])).size) {
          log(`retire-ssd: deferred ${label} (shared, linked, in use, or archive unavailable)`)
          complete = false
          continue
        }
        if (mode === 'apply') {
          const same = await digest(source) === await digest(backup)
          const current = await statIfPresent(source, { follow: false })
          if (!same || current?.ino !== info.ino || current.ctimeNs !== info.ctimeNs ||
            (await cachePathsInUse([source])).size || !(await verifyArchive())) {
            log(`retire-ssd: deferred ${label} (bytes differ, file changed, or in use)`)
            complete = false
            continue
          }
          await unlink(source)
        }
        log(`retire-ssd: ${mode === 'apply' ? 'removed' : 'would verify and remove'} ${label} (${human(Number(info.size))})`)
      } finally {
        await parent.close()
      }
    }
    return complete
  } finally {
    await directory.close()
  }
}
