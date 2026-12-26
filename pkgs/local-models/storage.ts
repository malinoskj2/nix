import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import type { BigIntStats, Dirent } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  symlink,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

declare global {
  interface JSON {
    rawJSON: (text: string) => object
  }
}

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code)
  )
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : 'Error'
}

export async function statIfPresent(
  path: string,
  options: { follow?: boolean } = {},
): Promise<BigIntStats | undefined> {
  try {
    return await (options.follow === false ? lstat : stat)(path, { bigint: true })
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTDIR')) throw error
    return undefined
  }
}

export async function children(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTDIR')) throw error
    return []
  }
}

export async function readJson(path: string): Promise<unknown> {
  // Python wrote nanosecond timestamps and inode numbers as JSON integers.
  return JSON.parse(
    await readFile(path, 'utf8'),
    (_key: string, value: unknown, context?: { source?: string }) => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        !Number.isSafeInteger(value) &&
        context?.source !== undefined &&
        /^-?\d+$/u.test(context.source)
      )
        return BigInt(context.source)
      return value
    },
  )
}

export async function atomicWrite(path: string, value: string | Uint8Array, mode = 0o644): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.publish-${randomUUID()}`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(value)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await chmod(temporary, mode)
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function atomicJson(path: string, value: unknown, mode?: number): Promise<void> {
  await atomicWrite(
    path,
    `${JSON.stringify(
      value,
      (_key, child: unknown) => (typeof child === 'bigint' ? JSON.rawJSON(child.toString()) : child),
      2,
    )}\n`,
    mode,
  )
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_DIRECTORY | constants.O_RDONLY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function link(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true })
  const temporary = `${destination}.new`
  await rm(temporary, { force: true })
  await symlink(source, temporary)
  await rename(temporary, destination)
}

export function within(path: string, area: string): boolean {
  const suffix = relative(area, path)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../')
}

async function realpathAllowMissing(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTDIR')) throw error
    return join(await realpathAllowMissing(dirname(path)), basename(path))
  }
}

export async function norm(path: string): Promise<string> {
  path = resolve(path)
  return join(await realpathAllowMissing(dirname(path)), basename(path))
}

async function flock(fd: number, flags: readonly string[], signal?: AbortSignal): Promise<number | null> {
  // The child locks the open file description shared with the parent.
  return new Promise<number | null>((accept, reject) => {
    const child = spawn('flock', [...flags, '3'], {
      stdio: ['ignore', 'ignore', 'inherit', fd],
      ...(signal ? { signal } : {}),
    })
    child.once('error', reject)
    child.once('exit', accept)
  })
}

export async function lockFile(path: string, mode: 'shared' | 'try-exclusive' | 'exclusive'): Promise<FileHandle | undefined> {
  await mkdir(dirname(path), { recursive: true })
  const handle = await open(path, 'a')
  return lockHandle(handle, path, mode)
}

export async function tryLockExisting(path: string, mode: 'try-shared' | 'try-exclusive'): Promise<FileHandle | undefined> {
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) return undefined
    throw error
  }
  return lockHandle(handle, path, mode)
}

async function lockHandle(
  handle: FileHandle, path: string, mode: 'shared' | 'try-shared' | 'try-exclusive' | 'exclusive',
): Promise<FileHandle | undefined> {
  try {
    const attempt = mode === 'try-shared' || mode === 'try-exclusive'
    const flags = [mode === 'shared' || mode === 'try-shared' ? '-s' : '-x', ...(attempt ? ['-n'] : [])]
    const result = await flock(handle.fd, flags)
    if (result === 0) return handle
    if (result !== 1 || !attempt) throw new Error(`Cannot acquire ${path}`)
  } catch (error) {
    await handle.close()
    throw error
  }
  await handle.close()
  return undefined
}

export async function withLock<T>(path: string, operation: (fd: number) => Promise<T>): Promise<T> {
  const handle = await lockFile(path, 'exclusive')
  if (handle === undefined) throw new Error(`Cannot acquire ${path}`)
  try {
    return await operation(handle.fd)
  } finally {
    await handle.close()
  }
}

const hubLockMode = 0o664

async function checkHubLock(handle: FileHandle): Promise<BigIntStats> {
  const stat = await handle.stat({ bigint: true })
  if (!stat.isFile()) throw new Error('Hub lock is not a regular file')
  if ((stat.mode & 0o777n) === BigInt(hubLockMode)) return stat
  try {
    await handle.chmod(hubLockMode)
  } catch (error) {
    // The Hub ignores permission errors on locks owned by another cache user.
    if (!hasCode(error, 'EPERM', 'EACCES')) throw error
  }
  return stat
}

interface HubLockWait {
  readonly signal: AbortSignal
  readonly onWait: () => void
  readonly sampleProgress: () => Promise<void>
}

async function pollHubLock(fd: number, { signal, onWait, sampleProgress }: HubLockWait): Promise<void> {
  const contended = 75
  for (let waiting = false; ; waiting = true) {
    signal.throwIfAborted()
    const result = await flock(fd, ['-x', '-n', '-E', String(contended)], signal)
    if (result === 0) return
    if (result !== contended) throw new Error('Cannot acquire Hub blob lock')
    if (!waiting) onWait()
    await sampleProgress()
    // A blocking flock can retain the descriptor after a watchdog exit.
    await delay(250, undefined, { signal })
  }
}

export async function acquireHubLock(path: string, options: HubLockWait): Promise<FileHandle> {
  await mkdir(dirname(path), { recursive: true })
  for (;;) {
    options.signal.throwIfAborted()
    const handle = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, hubLockMode)
    let acquired = false
    try {
      const held = await checkHubLock(handle)
      await pollHubLock(handle.fd, options)
      const current = await statIfPresent(path, { follow: false })
      // A peer may unlink its lock before releasing the old inode.
      if (current?.ino !== held.ino || current.dev !== held.dev) continue
      options.signal.throwIfAborted()
      acquired = true
      return handle
    } finally {
      // Keep the inode so existing waiters and new writers use the same flock.
      if (!acquired) await handle.close()
    }
  }
}

export interface ExpectedMount {
  readonly types: readonly string[]
  readonly source: string
}

const unescapeMount = (value: string): string => value.replaceAll(
  /\\([0-7]{3})/gu, (_escape, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)),
)

export async function mountIdentity(path: string, expected?: ExpectedMount): Promise<string | undefined> {
  // Access a child so a systemd automount resolves before reading mountinfo.
  const info = await statIfPresent(`${path}/.`)
  if (!info?.isDirectory() || await realpath(path) !== path) return undefined
  const handle = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY)
  try {
    const id = await mountOf(handle)
    const mounts = await readFile('/proc/self/mountinfo', 'utf8')
    const matching = mounts.split('\n').find(line => {
      const fields = line.split(' - ')[0]?.split(' ')
      return fields?.[0] === id && fields[4] !== undefined && unescapeMount(fields[4]) === path
    })
    const [type, source] = matching?.split(' - ')[1]?.split(' ') ?? []
    if (type === undefined || type === 'autofs' || source === undefined) return undefined
    if (expected !== undefined) {
      if (matching?.split(' ')[3] !== '/' || !expected.types.includes(type)) return undefined
      const actual = unescapeMount(source)
      if (actual !== expected.source && (!actual.startsWith('/dev/') || !expected.source.startsWith('/dev/') ||
        await realpath(expected.source) !== await realpath(actual))) return undefined
    }
    const opened = await handle.stat({ bigint: true })
    return `${opened.dev}:${opened.ino}:${id}`
  } finally {
    await handle.close()
  }
}

async function mountOf(handle: FileHandle): Promise<string> {
  const info = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8')
  const id = /^mnt_id:\s*(\d+)$/mu.exec(info)?.[1]
  if (id === undefined) throw new Error('Cannot identify the opened directory mount')
  return id
}

export class PinnedDirectory {
  readonly #handle: FileHandle
  readonly #mount: string
  readonly path: string

  private constructor(handle: FileHandle, mount: string) {
    this.#handle = handle
    this.#mount = mount
    this.path = `/proc/${process.pid}/fd/${handle.fd}`
  }

  static async open(path: string): Promise<PinnedDirectory> {
    const handle = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY)
    try {
      return new PinnedDirectory(handle, await mountOf(handle))
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  async directory(suffix: string, mode: 'read' | 'create'): Promise<PinnedDirectory> {
    const components = suffix.split('/').filter(Boolean)
    if (isAbsolute(suffix) || components.some(part => part === '..' || part === '.'))
      throw new Error('Unsafe storage directory')
    let current: PinnedDirectory | undefined
    try {
      for (const part of components) {
        const next = join((current ?? this).path, part)
        if (mode === 'create') {
          await mkdir(next).catch((error: unknown) => {
            if (!hasCode(error, 'EEXIST')) throw error
          })
        }
        const opened = await PinnedDirectory.open(next)
        if (opened.#mount !== this.#mount) {
          await opened.close()
          throw new Error(`Storage directory crosses a mount at ${part}`)
        }
        await current?.close()
        current = opened
      }
      if (current === undefined) throw new Error('Expected a storage subdirectory')
      return current
    } catch (error) {
      await current?.close()
      throw error
    }
  }

  async close(): Promise<void> {
    await this.#handle.close()
  }

  matchesIdentity(identity: string): boolean {
    return identity.endsWith(`:${this.#mount}`)
  }
}

export async function pinMount(path: string, identify: typeof mountIdentity, expected?: ExpectedMount): Promise<PinnedDirectory> {
  const identity = await identify(path, expected)
  if (identity === undefined) throw new Error(`Storage mount unavailable at ${path}`)
  const directory = await PinnedDirectory.open(path)
  try {
    const current = await identify(path, expected)
    const [opened, named] = await Promise.all([stat(directory.path, { bigint: true }), stat(path, { bigint: true })])
    const expectedId = identify !== mountIdentity || directory.matchesIdentity(identity)
    if (current !== identity || !expectedId || opened.dev !== named.dev || opened.ino !== named.ino)
      throw new Error(`Storage mount changed at ${path}`)
    return directory
  } catch (error) {
    await directory.close()
    throw error
  }
}

interface StoreOptions {
  readonly mountIdentity?: typeof mountIdentity
}

export class Stores {
  readonly paths: ReadonlyMap<string, string>
  readonly defaultName: string
  readonly #mounted: ReadonlySet<string>
  readonly #reserves: ReadonlyMap<string, bigint>
  readonly #pinned = new Map<string, string>()
  readonly #mountIdentity: typeof mountIdentity

  constructor(
    paths: Readonly<Record<string, string>>,
    defaultName: string,
    mounted: readonly string[],
    options: StoreOptions & { readonly reserves: Readonly<Record<string, number | bigint>> },
  ) {
    this.paths = new Map(Object.entries(paths))
    this.defaultName = defaultName
    this.#mounted = new Set(mounted.map((name) => this.path(name)))
    this.#reserves = new Map(
      Object.entries(options.reserves).map(([name, reserve]) => [this.path(name), BigInt(reserve)]),
    )
    this.#mountIdentity = options.mountIdentity ?? mountIdentity
  }

  path(name: string): string {
    const path = this.paths.get(name)
    if (path === undefined) throw new Error(`Unknown store: ${name}`)
    return path
  }

  async present(path: string): Promise<boolean> {
    if (!this.#mounted.has(path)) return (await statIfPresent(path))?.isDirectory() ?? false
    try {
      const identity = await this.#mountIdentity(path)
      if (identity === undefined) return false
      const pinned = this.#pinned.get(path)
      if (pinned !== undefined) return pinned === identity
      this.#pinned.set(path, identity)
      return true
    } catch (error) {
      if (hasCode(error, 'EACCES', 'EIO', 'ESTALE', 'ENOENT', 'ENOTDIR')) return false
      throw error
    }
  }

  async available(path: string): Promise<boolean> {
    try {
      if (this.#mounted.has(path)) {
        if (!(await this.present(path))) return false
      } else {
        await mkdir(path, { recursive: true })
      }
      await access(path, constants.W_OK)
      return true
    } catch (error) {
      if (!hasCode(error, 'EACCES', 'EIO', 'EPERM', 'EROFS', 'ESTALE', 'ENOENT', 'ENOTDIR', 'EEXIST'))
        throw error
      return false
    }
  }

  async verify(path: string, file?: string): Promise<void> {
    if (!this.#mounted.has(path)) return
    const identity = await this.#mountIdentity(path)
    if (identity === undefined || this.#pinned.get(path) !== identity)
      throw new Error('Mounted store changed since it was checked')
    if (
      file !== undefined &&
      (await stat(file, { bigint: true })).dev !== (await stat(path, { bigint: true })).dev
    ) {
      throw new Error('File is outside mounted store')
    }
  }

  async verifyRemoval(path: string): Promise<void> {
    for (const store of this.#mounted) {
      if (within(path, await norm(store))) await this.verify(store)
    }
  }

  async requireSpace(path: string, bytes: number): Promise<void> {
    const baseline = 2n * 1024n ** 3n
    const reserve = this.#reserves.get(path) ?? baseline
    const { bavail, bsize } = await statfs(path, { bigint: true })
    if (bavail * bsize < BigInt(bytes) + (reserve > baseline ? reserve : baseline)) {
      throw new Error('Insufficient free disk space including headroom')
    }
  }
}

const integer = z.union([z.number().int(), z.bigint()]).transform(BigInt)
export const signatureSchema = z.tuple([z.string(), integer, integer, integer, integer, integer, z.string()])
export type Signature = z.output<typeof signatureSchema>
export const stampsSchema = z.record(z.string(), signatureSchema)
