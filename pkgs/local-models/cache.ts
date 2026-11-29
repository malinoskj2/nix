import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'

import { digestOf, fingerprint, isPackaged, isStandalone, repoFolder } from './catalog.ts'
import type { ModelFile, RemoteFile } from './catalog.ts'
import { fileSignature, publicationPath, recordPublication, recoverPublication, sameMediaSignature } from './media-publication.ts'
import type { FileProof } from './media-publication.ts'
import { copyMedia } from './media-write.ts'
import type { MediaWriter } from './media-write.ts'
import { acquireHubLock, atomicJson, link, statIfPresent, syncDirectory, within } from './storage.ts'
import type { Signature, Stores } from './storage.ts'
import { human, quarantine, remoteUrl, transferFile } from './transfer.ts'
import type { HubSettings, Watch } from './transfer.ts'

const hashBlock = 8 * 1024 ** 2
interface Proof extends FileProof {
  readonly gitBlob?: boolean
}

function proof(file: RemoteFile): Proof {
  return { size: file.size, digest: digestOf(file), gitBlob: file.gitSha1 !== undefined }
}

async function hash(path: string, { size, gitBlob }: Proof, progress: (bytes: number) => void): Promise<string> {
  const digest = createHash(gitBlob === true ? 'sha1' : 'sha256')
  if (gitBlob === true) digest.update(`blob ${size}\0`)
  let bytes = 0
  for await (const chunk of createReadStream(path, { highWaterMark: hashBlock })) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected file bytes')
    digest.update(chunk)
    bytes += chunk.length
    progress(bytes)
  }
  return digest.digest('hex')
}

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
  readonly #receipted = new Set<string>()
  #dirty = false

  constructor(stampsPath: string, stamps: Readonly<Record<string, Signature>>, settings: CacheSettings) {
    this.stamps = new Map(Object.entries(stamps))
    this.#stampsPath = stampsPath
    this.#settings = settings
  }

  async save(): Promise<void> {
    if (!this.#dirty) return
    await atomicJson(this.#stampsPath, Object.fromEntries(this.stamps))
    if (this.#receipted.size > 0) {
      // Promote the verified stamp durably before retiring the publication journal.
      await syncDirectory(dirname(this.#stampsPath))
      for (const journal of this.#receipted) await rm(journal, { force: true })
      this.#receipted.clear()
    }
    this.#dirty = false
  }

  async forget(paths: ReadonlySet<string>): Promise<void> {
    for (const path of paths) {
      if (this.stamps.delete(path)) this.#dirty = true
    }
    await this.save()
  }

  async signature(path: string, file: RemoteFile): Promise<Signature | undefined> {
    return this.#signature(path, proof(file))
  }

  async #signature(path: string, file: Proof): Promise<Signature | undefined> {
    return fileSignature(path, file)
  }

  async valid(path: string, file: ModelFile, label: string): Promise<boolean> {
    if (isPackaged(file)) return Boolean((await statIfPresent(path))?.isFile())
    return this.#verified(path, proof(file), label)
  }

  async #verified(path: string, file: Proof, label: string): Promise<boolean> {
    const signature = await this.#signature(path, file)
    if (!signature) return false
    if (sameSignature(this.stamps.get(path), signature)) return true
    const measure = async (progress: (bytes: number) => void): Promise<string> => hash(path, file, progress)
    const digest = file.size >= 1024 ** 3
      ? await this.#settings.watch.run(`${label}: verifying`, file.size, measure)
      : await measure(() => undefined)
    if (digest !== file.digest || !sameSignature(await this.#signature(path, file), signature))
      return false
    this.stamps.set(path, signature)
    this.#dirty = true
    return true
  }

  #candidates(file: RemoteFile, store: string): string[] {
    const { stores, importCaches } = this.#settings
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
    return candidates
  }

  async #import(file: RemoteFile, target: string, store: string, label: string): Promise<boolean> {
    const { stores, log } = this.#settings
    const digest = digestOf(file)
    for (const source of this.#candidates(file, store)) {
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
      const blob = join(store, 'files', digest, 'imported')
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

  async #mediaSource(file: RemoteFile, store: string, label: string): Promise<string | undefined> {
    for (const path of this.#candidates(file, store)) {
      try {
        if (!(await statIfPresent(path))?.isFile()) continue
        const resolved = await realpath(path)
        if (within(resolved, store)) {
          if (await this.#trustedMedia(path, proof(file), store)) return resolved
        } else if (await this.valid(resolved, file, label)) return resolved
      } catch (error) {
        if (within(path, store)) throw error
        this.#settings.log(`${label}: skipped unreadable import source ${path}`)
      }
    }
    return undefined
  }

  async #mediaDownload(file: RemoteFile, label: string): Promise<string> {
    const { hub, watch, stores } = this.#settings
    if (hub.offline) throw new Error('Network transfers are disabled')
    const spool = join(dirname(this.#stampsPath), 'download-spool')
    await mkdir(spool, { recursive: true })
    const partial = join(spool, `${digestOf(file)}.part`)
    const current = (await statIfPresent(partial, { follow: false }))?.size ?? 0n
    await stores.requireSpace(spool, Math.max(0, file.size - Number(current)))
    const downloaded = await watch.run(`${label}: downloading`, file.size, async progress => transferFile({
      url: remoteUrl(file, hub.endpoint),
      size: file.size,
      partial,
      ...(!isStandalone(file) && hub.token !== undefined ? { token: hub.token } : {}),
      verifyStore: async () => { /* The spool is local. */ },
    }, progress))
    if (!(await this.valid(downloaded, file, label))) {
      await quarantine(downloaded)
      throw new Error('Downloaded file failed size/hash verification')
    }
    return downloaded
  }

  async obtainMedia(file: ModelFile, writer: MediaWriter, options: {
    readonly label: string; readonly mode: 'sync' | 'import-only'
  }): Promise<string> {
    const { label, mode } = options
    const target = mediaDestination(file, writer.store)
    const packaged = isPackaged(file)
    const checked = packaged ? await packagedProof(file.storePath) : proof(file)
    const journal = publicationPath(this.#stampsPath, target)
    if (await this.#completePublication(journal, target, checked, writer)) return target
    if (await statIfPresent(target, { follow: false })) {
      if (await this.#trustedMedia(target, checked, writer.store)) return target
      throw new Error(`Existing media file lacks matching verification metadata at ${target}, preserved for review`)
    }
    const source = packaged ? file.storePath : await this.#mediaSource(file, writer.store, label)
    if (source === undefined && !packaged && mode === 'sync' && !this.#settings.hub.offline)
      await writer.requireSpace(file.size)
    const downloaded = source === undefined && !packaged && mode === 'sync'
      ? await this.#mediaDownload(file, label) : undefined
    const input = source ?? downloaded
    if (input === undefined) throw new MissingImportError(`No verified import input for ${label}`)
    await this.#preparePublication({ journal, target, input, file: checked }, writer)
    if (!await this.#completePublication(journal, target, checked, writer)) throw new Error('Media publication journal is missing')
    if (downloaded !== undefined) await rm(downloaded, { force: true })
    return target
  }

  async #completePublication(journal: string, target: string, file: Proof, writer: MediaWriter): Promise<boolean> {
    const signature = await recoverPublication(journal, target, file, writer)
    if (signature === undefined) return false
    this.stamps.set(target, signature)
    this.#receipted.add(journal)
    this.#dirty = true
    return true
  }

  async #trustedMedia(path: string, file: Proof, store: string): Promise<boolean> {
    const stamp = await this.#signature(path, file)
    if (stamp === undefined || !within(stamp[0], store)) return false
    const trusted = sameMediaSignature(this.stamps.get(path), stamp) || sameMediaSignature(this.stamps.get(stamp[0]), stamp)
    if (trusted) this.stamps.set(stamp[0], stamp)
    return trusted
  }

  async #preparePublication(options: {
    readonly journal: string; readonly target: string; readonly input: string; readonly file: Proof
  }, writer: MediaWriter): Promise<void> {
    const { journal, target, input, file } = options
    const suffix = relative(writer.store, target)
    const directory = await writer.directory.directory(dirname(suffix), 'create')
    try {
      if (within(input, writer.store)) {
        const source = await this.#signature(input, file)
        if (source === undefined || !sameMediaSignature(this.stamps.get(input), source))
          throw new Error('Media import source changed')
        await writer.verify()
        await recordPublication(journal, { target, source })
        return
      }
      await writer.requireSpace(file.size)
      const before = await this.#signature(input, file)
      if (before === undefined || (this.stamps.has(input) && !sameSignature(this.stamps.get(input), before)))
        throw new Error('Import source changed before copying')
      const staging = await mkdtemp(join(directory.path, '.payload-'))
      let preserve = false
      try {
        const staged = join(staging, 'data')
        await copyMedia(input, staged, writer.lock)
        const source = await this.#signature(staged, file)
        if (source?.[0] !== join(dirname(target), basename(staging), 'data') ||
          !sameSignature(await this.#signature(input, file), before)) throw new Error('Import input or destination changed during copy')
        await writer.verify()
        await syncDirectory(staging)
        await syncDirectory(directory.path)
        // Keep the verified inode unchanged across publication so recovery can compare its exact metadata.
        preserve = true
        await recordPublication(journal, { target, source })
      } finally {
        if (!preserve) await rm(staging, { recursive: true, force: true })
      }
    } finally {
      await directory.close()
    }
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

export class MissingImportError extends Error {
  override readonly name = 'MissingImportError'
}

async function packagedProof(path: string): Promise<Proof> {
  const source = await statIfPresent(path)
  if (!source?.isFile()) throw new Error('Packaged asset missing')
  const size = Number(source.size)
  return { size, digest: await hash(path, { size, digest: '' }, () => undefined) }
}
