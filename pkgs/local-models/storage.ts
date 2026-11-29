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

export async function atomicWrite(path: string, value: string | Uint8Array): Promise<void> {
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
    await chmod(temporary, 0o644)
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  await atomicWrite(
    path,
    `${JSON.stringify(
      value,
      (_key, child: unknown) => (typeof child === 'bigint' ? JSON.rawJSON(child.toString()) : child),
      2,
    )}\n`,
  )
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
  try {
    const flags = mode === 'shared' ? ['-s'] : mode === 'try-exclusive' ? ['-x', '-n'] : ['-x']
    const result = await flock(handle.fd, flags)
    if (result === 0) return handle
    if (result !== 1 || mode !== 'try-exclusive') throw new Error(`Cannot acquire ${path}`)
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

export async function mountIdentity(path: string): Promise<string | undefined> {
  // Access a child so a systemd automount resolves before reading mountinfo.
  const info = await statIfPresent(`${path}/.`)
  if (!info?.isDirectory()) return undefined
  const mountPath = await realpath(path)
  const mounts = await readFile('/proc/self/mountinfo', 'utf8')
  const matching = mounts
    .split('\n')
    .filter(
      (line) =>
        !line.split(' - ')[1]?.startsWith('autofs ') &&
        line
          .split(' ')[4]
          ?.replaceAll(/\\([0-7]{3})/gu, (_escape, octal: string) =>
            String.fromCharCode(Number.parseInt(octal, 8)),
          ) === mountPath,
    )
  if (!matching.length) return undefined
  return `${info.dev}:${info.ino}:${matching.map((line) => line.split(' ')[0]).join(',')}`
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
const signatureSchema = z.tuple([z.string(), integer, integer, integer, integer, integer, z.string()])
export type Signature = z.output<typeof signatureSchema>
export const stampsSchema = z.record(z.string(), signatureSchema)
