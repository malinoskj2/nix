import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

export function keyPath(runtime: string | undefined): string {
  if (!runtime || !isAbsolute(runtime)) throw new Error('Basalt requires an absolute XDG_RUNTIME_DIR')
  return join(runtime, 'basalt-a3b', 'key')
}

export async function serviceKey(runtime: string | undefined, create = false): Promise<string> {
  const path = keyPath(runtime)
  const directory = dirname(path)
  if (create) await mkdir(directory, { mode: 0o700, recursive: true })
  const parent = await lstat(directory)
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) {
    throw new Error('Basalt key directory must be owned by this user with mode 0700')
  }
  if (create) {
    try {
      const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try { await file.writeFile(`${randomBytes(32).toString('hex')}\n`) } finally { await file.close() }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o600 || metadata.size !== 65) {
      throw new Error('Basalt key must be owned by this user with mode 0600')
    }
    const key = (await file.readFile('utf8')).trim()
    if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error('Invalid Basalt service key')
    return key
  } finally {
    await file.close()
  }
}
