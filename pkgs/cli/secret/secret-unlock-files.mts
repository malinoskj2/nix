import { constants, promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { lockFile, publishStage } from './secret-unlock-linux.mts'

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

async function stat(path: string) {
  try {
    return await fs.stat(path)
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return undefined
    throw error
  }
}

export async function exists(path: string): Promise<boolean> {
  return (await stat(path)) !== undefined
}

export async function unlocked(path: string): Promise<boolean> {
  return ((await stat(path))?.size ?? 0) > 0
}

export async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await fs.unlink(path)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }
}

export async function syncPath(path: string, flags = constants.O_RDONLY): Promise<void> {
  const handle = await fs.open(path, flags)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function makeDirs(path: string): Promise<void> {
  if ((await stat(path))?.isDirectory()) return
  if (path === dirname(path)) throw new Error(`directory unavailable: ${path}`)
  await makeDirs(dirname(path))
  try {
    await fs.mkdir(path, { mode: 0o700 })
  } catch (error) {
    if (hasCode(error, 'EEXIST') && (await stat(path))?.isDirectory()) return
    throw error
  }
  await syncPath(dirname(path), constants.O_DIRECTORY)
}

export async function writeAtomic(path: string, data: Buffer): Promise<void> {
  const directory = dirname(path)
  await makeDirs(directory)
  const temporary = `${path}.${process.pid}.tmp`
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(temporary, path)
  } catch (error) {
    await unlinkIfPresent(temporary)
    throw error
  }
  await syncPath(directory, constants.O_DIRECTORY)
}

export async function writeStage(path: string, key: Buffer): Promise<void> {
  const directory = dirname(path)
  await makeDirs(directory)
  publishStage(directory, path, key)
  await syncPath(directory, constants.O_DIRECTORY)
}

async function withPendingLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const directory = dirname(path)
  await makeDirs(directory)
  const handle = await fs.open(directory, constants.O_DIRECTORY)
  try {
    if (!lockFile(handle.fd, 'wait')) throw new Error('could not lock the pending marker directory')
    return await work()
  } finally {
    await handle.close()
  }
}

export async function markPending(path: string): Promise<void> {
  await withPendingLock(path, async () => {
    await writeAtomic(path, Buffer.alloc(0))
  })
}

export async function settlePending(path: string, matchesShadow: () => boolean): Promise<boolean> {
  const marker = await withPendingLock(path, async () => {
    if (!await exists(path)) await writeAtomic(path, Buffer.alloc(0))
    return fs.open(path, 'r')
  })
  try {
    // Pin the inode across the shadow check. A concurrent writer always replaces it.
    const previous = await marker.stat({ bigint: true })
    if (!matchesShadow()) return false
    return await withPendingLock(path, async () => {
      const current = await fs.stat(path, { bigint: true })
      if (current.dev !== previous.dev || current.ino !== previous.ino) return false
      await fs.unlink(path)
      return true
    })
  } finally {
    await marker.close()
  }
}

export async function readSecretFile(path: string): Promise<Buffer> {
  const handle = await fs.open(path, 'r')
  try {
    const buffer = Buffer.alloc((await handle.stat()).size)
    try {
      await handle.read(buffer)
      return buffer
    } catch (error) {
      buffer.fill(0)
      throw error
    }
  } finally {
    await handle.close()
  }
}

export async function lock(keyFile: string, mode: 'wait' | 'nonblocking'): Promise<FileHandle | undefined> {
  const directory = dirname(keyFile)
  await makeDirs(directory)
  const handle = await fs.open(join(directory, '.lock'), constants.O_RDWR | constants.O_CREAT, 0o600)
  try {
    if (lockFile(handle.fd, mode)) return handle
  } catch (error) {
    await handle.close()
    throw error
  }
  await handle.close()
  return undefined
}

export async function stagedFiles(directory: string): Promise<string[]> {
  if (!(await stat(directory))?.isDirectory()) return []
  return (await fs.readdir(directory)).map((name) => join(directory, name))
}
