import { spawn } from 'node:child_process'
import { access, mkdtemp, realpath, rename, rm, statfs } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

import { fingerprint, generatedPack, packEngines } from './catalog.ts'
import type { Catalog, PackEngine } from './catalog.ts'
import { children, mountIdentity, pinMount, statIfPresent, withLock, within } from './storage.ts'
import type { PinnedDirectory } from './storage.ts'

export interface MediaWriter {
  readonly store: string
  readonly directory: PinnedDirectory
  readonly requireSpace: (bytes: number) => Promise<void>
  readonly lock: number
  readonly verify: () => Promise<void>
}

interface MediaConfig {
  readonly root: string
  readonly catalog: Catalog
  readonly identifyMount?: typeof mountIdentity
}

export async function withMedia<T>(
  { root, catalog, identifyMount = mountIdentity }: MediaConfig, operation: (writer: MediaWriter) => Promise<T>,
): Promise<T> {
  const name = catalog.defaultStore
  const store = name === undefined ? undefined : catalog.stores?.[name]
  if (name === undefined || store === undefined || !catalog.mountedStores?.includes(name))
    throw new Error('No mounted media store is configured')
  const expected = catalog.storeMounts?.[name]
  if (identifyMount === mountIdentity && expected === undefined)
    throw new Error('No expected media mount is configured')
  const reserve = BigInt(catalog.storeReserves?.[name] ?? (2 * 1024 ** 3))
  return withLock(join(root, '.state', 'media-write.lock'), async lock => {
    const expectedIdentity = await identifyMount(store, expected)
    const directory = await pinMount(store, identifyMount, expected)
    try {
      const verify = async (): Promise<void> => {
        if (expectedIdentity === undefined || await identifyMount(store, expected) !== expectedIdentity)
          throw new Error(`Media mount changed at ${store}`)
      }
      await verify()
      await access(directory.path, constants.W_OK)
      const requireSpace = async (bytes: number): Promise<void> => {
        const { bavail, bsize } = await statfs(directory.path, { bigint: true })
        if (bavail * bsize < BigInt(bytes) + reserve) throw new Error('Insufficient media space including the reserve')
      }
      return await operation({ store, directory, requireSpace, lock, verify })
    } finally {
      await directory.close()
    }
  })
}

export async function copyMedia(source: string, destination: string, lock: number): Promise<void> {
  return new Promise((accept, reject) => {
    const child = spawn('rsync', ['-a', '--partial', '--fsync', '--timeout=120', '--', source, destination], {
      stdio: ['ignore', 'inherit', 'inherit', lock],
    })
    child.once('error', reject)
    child.once('close', code => code === 0 ? accept() : reject(new Error(`rsync exited with status ${String(code)}`)))
  })
}

type PackFile = readonly [path: string, size: number, inode: bigint, modified: bigint, changed: bigint]

async function packFiles(path: string, base = path): Promise<PackFile[]> {
  const info = await statIfPresent(path, { follow: false })
  if (info?.isFile()) return [[relative(base, path), Number(info.size), info.ino, info.mtimeNs, info.ctimeNs]]
  if (!info?.isDirectory()) throw new Error(`Invalid pack file at ${path}`)
  const files: PackFile[] = []
  for (const child of await children(path)) files.push(...await packFiles(join(path, child.name), base))
  return files.sort(([left], [right]) => left.localeCompare(right))
}

const packContents: Record<PackEngine, readonly string[]> = {
  strata: ['experts.bin', 'native_experts.txt', 'source.json', 'tokenizer/vocab.json', 'tokenizer/tokenizer.json'],
  basalt: ['model.basalt', 'source.json'],
}

async function checkPack(path: string, engine: PackEngine): Promise<PackFile[]> {
  for (const name of packContents[engine]) {
    const info = await statIfPresent(join(path, name), { follow: false })
    if (!info?.isFile() || info.size === 0n) throw new Error(`Incomplete ${packEngines[engine]} pack at ${path}`)
  }
  return packFiles(path)
}

export async function publishPack(config: MediaConfig, input: string, output: string): Promise<void> {
  const { engine } = generatedPack(config.catalog, output)
  const name = packEngines[engine]
  const source = await realpath(input)
  await withMedia(config, async writer => {
    if (within(source, writer.store)) throw new Error(`${name} pack staging requires a local input`)
    const files = await checkPack(source, engine)
    await writer.requireSpace(files.reduce((bytes, [, size]) => bytes + size, 0))
    const directory = await writer.directory.directory(dirname(relative(writer.store, output)), 'create')
    try {
      const target = join(directory.path, basename(output))
      if (await statIfPresent(target, { follow: false })) throw new Error(`Existing ${name} pack preserved at ${output}`)
      const staging = await mkdtemp(join(directory.path, '.pack-'))
      try {
        await copyMedia(`${source}/`, `${staging}/`, writer.lock)
        const staged = await checkPack(staging, engine)
        const sizes = (entries: readonly PackFile[]): string => fingerprint(entries.map(([path, size]) => [path, size]))
        if (sizes(staged) !== sizes(files) || fingerprint(await checkPack(source, engine)) !== fingerprint(files))
          throw new Error(`${name} pack changed during transfer`)
        await writer.verify()
        await rename(staging, target)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
    } finally {
      await directory.close()
    }
  })
}

export async function checkPackDestination(config: MediaConfig, output: string): Promise<void> {
  const { engine } = generatedPack(config.catalog, output)
  await withMedia(config, async writer => {
    await writer.requireSpace(0)
    if (await statIfPresent(output, { follow: false })) throw new Error(`Existing ${packEngines[engine]} pack preserved at ${output}`)
  })
}
