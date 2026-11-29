import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, mkdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'

import { digestOf, fingerprint, isPackaged, isStandalone, repoFolder } from './catalog.ts'
import type { ModelFile, RemoteFile } from './catalog.ts'
import { acquireHubLock, atomicJson, link, statIfPresent, within } from './storage.ts'
import type { Signature, Stores } from './storage.ts'
import { human, quarantine, remoteUrl, transferFile } from './transfer.ts'
import type { HubSettings, Watch } from './transfer.ts'

const hashBlock = 8 * 1024 ** 2

export function destination(file: ModelFile, store: string): string {
  if (isPackaged(file)) return file.storePath
  if (isStandalone(file)) return join(store, 'files', file.sha256, file.path)
  return join(store, 'huggingface', repoFolder(file), 'snapshots', file.revision, file.path)
}

export function mediaDestination(file: ModelFile, store: string): string {
  if (!isPackaged(file)) return destination(file, store)
  return join(store, 'files', fingerprint(file.storePath), basename(file.storePath))
}

function blobPath(file: RemoteFile, store: string): string {
  if (isStandalone(file)) return destination(file, store)
  return join(store, 'huggingface', repoFolder(file), 'blobs', digestOf(file))
}

function sameSignature(left: Signature | undefined, right: Signature): boolean {
  return Boolean(left && right.every((value, index) => value === left[index]))
}

export interface CacheSettings {
  readonly stores: Stores
  readonly importCaches: readonly string[]
  readonly hub: HubSettings
  readonly watch: Watch
  readonly log: (message: string) => void
}

export class Cache {
  readonly stamps: Map<string, Signature>
  readonly #stampsPath: string
  readonly #settings: CacheSettings
  #dirty = false

  constructor(stampsPath: string, stamps: Readonly<Record<string, Signature>>, settings: CacheSettings) {
    this.stamps = new Map(Object.entries(stamps))
    this.#stampsPath = stampsPath
    this.#settings = settings
  }

  async save(): Promise<void> {
    if (!this.#dirty) return
    await atomicJson(this.#stampsPath, Object.fromEntries(this.stamps))
    this.#dirty = false
  }

  async forget(paths: ReadonlySet<string>): Promise<void> {
    for (const path of paths) {
      if (this.stamps.delete(path)) this.#dirty = true
    }
    await this.save()
  }

  async signature(path: string, file: RemoteFile): Promise<Signature | undefined> {
    const stat = await statIfPresent(path)
    if (!stat?.isFile() || stat.size !== BigInt(file.size)) return undefined
    return [await realpath(path), stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, digestOf(file)]
  }

  async valid(path: string, file: ModelFile, label: string): Promise<boolean> {
    if (isPackaged(file)) return Boolean((await statIfPresent(path))?.isFile())
    const signature = await this.signature(path, file)
    if (!signature) return false
    if (sameSignature(this.stamps.get(path), signature)) return true
    const hash = createHash(typeof file.sha256 === 'string' ? 'sha256' : 'sha1')
    if (typeof file.gitSha1 === 'string') hash.update(`blob ${file.size}\0`)
    async function measure(progress: (bytes: number) => void): Promise<void> {
      let bytes = 0
      for await (const chunk of createReadStream(path, { highWaterMark: hashBlock })) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected file bytes')
        hash.update(chunk)
        bytes += chunk.length
        progress(bytes)
      }
    }
    if (file.size >= 1024 ** 3) await this.#settings.watch.run(`${label}: verifying`, file.size, measure)
    else await measure(() => undefined)
    if (hash.digest('hex') !== digestOf(file) || !sameSignature(await this.signature(path, file), signature))
      return false
    this.stamps.set(path, signature)
    this.#dirty = true
    return true
  }

  async #import(file: RemoteFile, target: string, store: string, label: string): Promise<boolean> {
    const { stores, importCaches, log } = this.#settings
    const digest = digestOf(file)
    const others = [...new Set(stores.paths.values())].filter((path) => path !== store)
    const ordered = [store, ...others]
    const imported = (path: string): string => join(path, 'files', digest, 'imported')
    const candidates = [
      ...(file.imports ?? []),
      ...ordered.map(imported),
      ...others.map((other) => destination(file, other)),
    ]
    if (!isStandalone(file)) {
      candidates.push(...ordered.map((path) => blobPath(file, path)))
      candidates.push(
        ...importCaches.map((cache) => join(cache, repoFolder(file), 'snapshots', file.revision, file.path)),
      )
    }

    for (const source of candidates) {
      let resolved: string
      try {
        if (!(await this.valid(source, file, label))) continue
        resolved = await realpath(source)
      } catch (error) {
        if (within(source, store)) throw error
        log(`import: skipped unreadable ${source}`)
        continue
      }
      await stores.verify(store)
      if (['huggingface', 'files'].some((area) => within(resolved, join(store, area)))) {
        await link(resolved, target)
        return true
      }
      const blob = imported(store)
      const result = await this.#copyImport(file, { source: resolved, blob, store, label })
      if (result === 'skip') continue
      await stores.verify(store, blob)
      await link(blob, target)
      return true
    }
    return false
  }

  async #copyImport(
    file: RemoteFile,
    options: { source: string; blob: string; store: string; label: string },
  ): Promise<'ready' | 'skip'> {
    const { source, blob, store, label } = options
    const { stores, log } = this.#settings
    if (await this.valid(blob, file, label)) return 'ready'
    await stores.requireSpace(store, file.size)
    await mkdir(dirname(blob), { recursive: true })
    const temporary = `${blob}.importing`
    await rm(temporary, { force: true })
    try {
      await copyFile(source, temporary, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      if (!(await this.valid(temporary, file, label))) return 'skip'
      await stores.verify(store, temporary)
      await rename(temporary, blob)
      this.stamps.delete(temporary)
      return 'ready'
    } catch (error) {
      if (within(source, store)) throw error
      log(`import: copy from ${source} failed`)
      return 'skip'
    } finally {
      await stores.verify(store)
      await rm(temporary, { force: true })
    }
  }

  async obtain(file: ModelFile, store: string, label: string): Promise<string> {
    const { stores } = this.#settings
    const target = destination(file, store)
    if (!isPackaged(file)) await stores.verify(store)
    if (await this.valid(target, file, label)) {
      if (!isPackaged(file)) await stores.verify(store, target)
      return target
    }
    if (isPackaged(file)) throw new Error('Packaged asset missing')
    if (isStandalone(file)) return this.#repair(file, store, label)
    const lock = join(store, 'huggingface', '.locks', repoFolder(file), `${digestOf(file)}.lock`)
    const partial = `${blobPath(file, store)}.incomplete`
    const waiting = `${label}: waiting for Hub blob lock`
    const handle = await this.#settings.watch.run(waiting, file.size, async (progress, signal) =>
      acquireHubLock(lock, {
        signal,
        onWait: () => this.#settings.log(waiting),
        sampleProgress: async () => {
          const stat = await statIfPresent(partial, { follow: false })
          progress(stat?.isFile() ? Number(stat.size) : 0)
        },
      }),
    )
    try {
      await stores.verify(store)
      if (await this.valid(target, file, label)) {
        await stores.verify(store, target)
        return target
      }
      return await this.#repair(file, store, label)
    } finally {
      await handle.close()
    }
  }

  async importAvailable(file: RemoteFile, store: string, label: string): Promise<boolean> {
    const target = destination(file, store)
    await this.#settings.stores.verify(store)
    const ready = await this.valid(target, file, label) || await this.#import(file, target, store, label)
    if (ready) await this.#settings.stores.verify(store, target)
    return ready
  }

  async materializePackaged(file: ModelFile, store: string, label: string): Promise<string> {
    if (!isPackaged(file)) return this.obtain(file, store, label)
    const { stores } = this.#settings
    await stores.verify(store)
    const source = await statIfPresent(file.storePath)
    if (!source?.isFile()) throw new Error('Packaged asset missing')
    const target = mediaDestination(file, store)
    const existing = await statIfPresent(target)
    if (!existing?.isFile() || existing.size !== source.size) {
      await stores.requireSpace(store, Number(source.size))
      await mkdir(dirname(target), { recursive: true })
      const staged = `${target}.importing`
      await copyFile(file.storePath, staged)
      await stores.verify(store, staged)
      await rename(staged, target)
    }
    await stores.verify(store, target)
    return target
  }

  async #repair(file: RemoteFile, store: string, label: string): Promise<string> {
    const { stores } = this.#settings
    const target = destination(file, store)
    if (!(await this.#import(file, target, store, label))) {
      const restart = isStandalone(file) ? `${target}.part.restarting` : undefined
      if (restart !== undefined) {
        await stores.verify(store)
        await rm(restart, { force: true })
      }
      await stores.requireSpace(store, file.size)
      await stores.verify(store)
      if (await statIfPresent(target)) {
        const damaged = await realpath(target)
        const imported = join(store, 'files', digestOf(file), 'imported')
        if (damaged === target || damaged === blobPath(file, store) || damaged === imported)
          await quarantine(damaged)
        await rm(target, { force: true })
      }
      try {
        await this.#download(file, { store, label, restart })
      } finally {
        if (restart !== undefined) {
          await stores.verify(store)
          await rm(restart, { force: true })
        }
      }
    }
    await stores.verify(store, target)
    return target
  }

  async #download(
    file: RemoteFile,
    { store, label, restart }: { store: string; label: string; restart: string | undefined },
  ): Promise<void> {
    const { stores, hub, watch, log } = this.#settings
    const standalone = isStandalone(file)
    const blob = blobPath(file, store)
    const partial = blob + (standalone ? '.part' : '.incomplete')
    const verifyStore = async (): Promise<void> => stores.verify(store)
    await verifyStore()

    const existing = await statIfPresent(partial, { follow: false })
    const complete = existing?.isFile() && existing.size === BigInt(file.size)
    const verified = complete && (await this.valid(partial, file, label))
    if (complete && !verified) {
      await verifyStore()
      await quarantine(partial)
    }
    let downloaded = partial
    if (!verified) {
      if (!standalone && hub.offline) throw new Error('Hub is offline')
      log(`${label}: downloading ${human(file.size)}`)
      downloaded = await watch.run(`${label}: downloading`, file.size, async (progress) =>
        transferFile(
          {
            url: remoteUrl(file, hub.endpoint),
            size: file.size,
            partial,
            verifyStore,
            ...(restart !== undefined ? { restart } : {}),
            ...(!standalone && hub.token !== undefined ? { token: hub.token } : {}),
          },
          progress,
        ),
      )
    }
    await this.#publishDownload(file, { store, label, blob, partial, downloaded })
  }

  async #publishDownload(
    file: RemoteFile,
    { store, label, blob, partial, downloaded }: {
      store: string
      label: string
      blob: string
      partial: string
      downloaded: string
    },
  ): Promise<void> {
    const { stores } = this.#settings
    const standalone = isStandalone(file)
    await stores.verify(store, downloaded)
    if (!(await this.valid(downloaded, file, label))) {
      await stores.verify(store)
      if (downloaded === partial) await quarantine(partial)
      throw new Error('Downloaded file failed size/hash verification')
    }
    await stores.verify(store)
    if (!standalone && (await statIfPresent(blob, { follow: false }))) await quarantine(blob)
    if (downloaded !== partial) await rename(downloaded, partial)
    await rename(partial, blob)
    if (!standalone) {
      const target = destination(file, store)
      await link(relative(dirname(target), blob), target)
    }
    // Record the published inode and timestamps after rename updated ctime.
    const target = destination(file, store)
    const signature = await this.signature(target, file)
    const verifiedSignature = this.stamps.get(downloaded)
    this.stamps.delete(downloaded)
    if (
      !signature ||
      signature[1] !== verifiedSignature?.[1] ||
      signature[2] !== verifiedSignature[2] ||
      signature[4] !== verifiedSignature[4]
    ) {
      throw new Error('File changed during publication')
    }
    this.stamps.set(target, signature)
    this.#dirty = true
  }
}
