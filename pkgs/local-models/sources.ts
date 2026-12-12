import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Dirent, Stats } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readdir, readlink, realpath, rename, rm, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import type { Catalog, Entry } from './catalog.ts'
import { errorName, hasCode, statIfPresent, within } from './storage.ts'

export interface SourceReport {
  readonly revision: string
  readonly path: string
  readonly status: 'ready' | 'missing'
  readonly reason?: string
}

export function sourcePath(root: string, repository: string, revision: string): string {
  const [owner = '', name = ''] = repository.split('/')
  return join(root, 'sources', owner, name, revision)
}

export function extrasPath(root: string, alias: string): string {
  return join(root, 'extras', alias)
}

export function wantedSources(catalog: Catalog, entries: Iterable<readonly [string, Entry]>): Map<string, string> {
  const wanted = new Map<string, string>()
  for (const [, entry] of entries) {
    for (const repository of entry.extras?.sources ?? []) {
      const revision = catalog.runtimeSources?.[repository]
      if (revision === undefined) throw new Error(`Source ${repository} has no pinned revision`)
      wanted.set(repository, revision)
    }
  }
  return wanted
}

const proxyVariables = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']

// Upstream code is untrusted data: Git runs without user or system config, hooks or
// filters, and only over the base URL's protocol, and the tree is written by `git archive`.
function git(args: readonly string[], options: { readonly protocol: string; readonly stdout?: 'pipe' }): ReturnType<typeof spawn> {
  return spawn('git', [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'protocol.allow=never',
    '-c', `protocol.${options.protocol}.allow=always`,
    '-c', 'fetch.recurseSubmodules=false',
    '-c', 'transfer.fsckObjects=true',
    '-c', 'http.lowSpeedLimit=1000',
    '-c', 'http.lowSpeedTime=60',
    ...args,
  ], {
    stdio: ['ignore', options.stdout ?? 'ignore', 'pipe'],
    // Its own process group, so a deadline also stops the remote helpers it starts.
    detached: true,
    env: {
      PATH: process.env['PATH'] ?? '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/bin/false',
      HOME: '/nonexistent',
      ...Object.fromEntries(proxyVariables.flatMap((name) => {
        const value = process.env[name]
        return value === undefined ? [] : [[name, value]]
      })),
    },
  })
}

export const sourceDeadlineMs = 30 * 60 * 1000
export const sourceMaxBytes = 2 * 1024 * 1024 * 1024

interface Limit {
  readonly path: string
  readonly maxBytes: number
}

// Paths stay Buffers wherever names come from upstream, so a name that isn't valid UTF-8 is
// never decoded to U+FFFD and mistaken for another entry.
const slash = Buffer.from('/')

function child(parent: Buffer, name: Buffer): Buffer {
  return Buffer.concat([parent, slash, name])
}

async function lstatIfPresent(path: Buffer): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) return undefined
    throw error
  }
}

async function entries(path: Buffer): Promise<Dirent<Buffer>[]> {
  return readdir(path, { encoding: 'buffer', withFileTypes: true })
}

const minimumEntryBytes = 4096

// What an entry costs on disk, at least a block, so millions of empty files count too.
function entryBytes(info: Stats): number {
  return Math.max(minimumEntryBytes, info.size, info.blocks * 512)
}

async function treeBytes(path: Buffer, stop: number): Promise<number> {
  let total = 0
  const pending = [path]
  while (pending.length) {
    const current = pending.pop() ?? path
    let items
    try {
      items = await entries(current)
    } catch (error) {
      if (hasCode(error, 'ENOENT', 'ENOTDIR')) continue
      throw error
    }
    for (const item of items) {
      const path = child(current, item.name)
      const info = await lstatIfPresent(path)
      if (info === undefined) continue
      total += entryBytes(info)
      if (total > stop) return total
      if (info.isDirectory()) pending.push(path)
    }
  }
  return total
}

export async function fileOrTreeBytes(path: string, stop: number): Promise<number> {
  const target = Buffer.from(path)
  const info = await lstatIfPresent(target)
  if (info === undefined) return 0
  return info.isDirectory() ? treeBytes(target, stop) : entryBytes(info)
}

function overLimit(label: string, limit: Limit): Error {
  return new Error(`${label} exceeded its ${String(limit.maxBytes)} byte limit`)
}

function stop(child: ReturnType<typeof spawn>): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

// sync.lock is held throughout, so every step has a hard deadline, and a step that writes
// upstream data has a byte limit on what it writes.
async function finished(child: ReturnType<typeof spawn>, label: string, deadlineMs: number, limit?: Limit): Promise<string> {
  let expired = false
  let oversized = false
  let done = false
  const timer = setTimeout(() => {
    expired = true
    if (!done) stop(child)
  }, deadlineMs)
  let polling = false
  const poll = limit === undefined ? undefined : setInterval(() => {
    if (polling || oversized) return
    polling = true
    fileOrTreeBytes(limit.path, limit.maxBytes).then((bytes) => {
      if (bytes > limit.maxBytes && !done) {
        oversized = true
        stop(child)
      }
    }, () => undefined).finally(() => {
      polling = false
    })
  }, 250)
  const failure = (error: unknown): unknown => {
    if (oversized && limit !== undefined) return overLimit(label, limit)
    if (expired) return new Error(`${label} exceeded its ${Math.round(deadlineMs / 1000)} s deadline`)
    return error
  }
  try {
    const output = await collect(child, label).finally(() => {
      done = true
    })
    if (oversized || expired) throw failure(undefined)
    if (limit !== undefined && await fileOrTreeBytes(limit.path, limit.maxBytes) > limit.maxBytes) throw overLimit(label, limit)
    return output
  } catch (error) {
    throw failure(error)
  } finally {
    clearTimeout(timer)
    if (poll !== undefined) clearInterval(poll)
  }
}

async function collect(child: ReturnType<typeof spawn>, label: string): Promise<string> {
  let output = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => { output += chunk })
  let detail = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => { detail = (detail + chunk).slice(-512) })
  const code = await new Promise<number | null>((accept, reject) => {
    child.once('error', reject)
    child.once('close', accept)
  })
  if (code !== 0) throw new Error(`${label} failed (${String(code)}): ${detail.trim().split('\n').at(-1) ?? ''}`)
  return output
}

const maxLinkHops = 40

const dot = Buffer.from('.')
const dotDot = Buffer.from('..')

function components(path: Buffer): Buffer[] {
  const parts: Buffer[] = []
  let start = 0
  for (;;) {
    const end = path.indexOf(0x2f, start)
    const part = path.subarray(start, end === -1 ? undefined : end)
    if (part.length && !part.equals(dot)) parts.push(part)
    if (end === -1) return parts
    start = end + 1
  }
}

function under(root: Buffer, parts: readonly Buffer[]): Buffer {
  return parts.reduce((path, part) => child(path, part), root)
}

// Whether a symlink inside root resolves, through any chain of links, to a path inside root.
// A link that dangles inside root counts as contained; nothing outside root is ever read.
async function linkStaysInside(root: Buffer, parents: readonly Buffer[], link: Buffer): Promise<boolean> {
  let hops = 0
  const resolved = [...parents]
  const first = await readlink(link, { encoding: 'buffer' })
  if (first[0] === 0x2f) return false
  const pending = components(first)
  while (pending.length) {
    const part = pending.shift() ?? dot
    if (part.equals(dotDot)) {
      if (!resolved.length) return false
      resolved.pop()
      continue
    }
    resolved.push(part)
    const path = under(root, resolved)
    const info = await lstatIfPresent(path)
    if (!info?.isSymbolicLink()) continue
    if (++hops > maxLinkHops) return false
    const target = await readlink(path, { encoding: 'buffer' })
    if (target[0] === 0x2f) return false
    resolved.pop()
    pending.unshift(...components(target))
  }
  return true
}

// A path for logs: lossy, and without control characters.
export function displayPath(path: Buffer): string {
  return path.toString('utf8').replaceAll(/[\p{C}]/gu, '?')
}

// Drops every symlink whose target leaves root, so nothing that follows a link from the
// checkout reaches the host's files. Every link is judged before any is dropped, since
// dropping one would turn a chain through it into an in-tree dangling link.
// Returns the dropped links relative to root.
export async function dropEscapingLinks(rootPath: string | Buffer): Promise<Buffer[]> {
  const root = Buffer.from(rootPath)
  const escaping: { readonly directory: Buffer; readonly path: Buffer; readonly relative: Buffer }[] = []
  const visit = async (parents: readonly Buffer[]): Promise<void> => {
    const directory = under(root, parents)
    for (const item of await entries(directory)) {
      const path = child(directory, item.name)
      if (item.isDirectory()) await visit([...parents, item.name])
      else if (item.isSymbolicLink() && !(await linkStaysInside(root, parents, path))) {
        escaping.push({ directory, path, relative: Buffer.concat([...parents, item.name].flatMap((part, index) => index ? [slash, part] : [part])) })
      }
    }
  }
  await visit([])
  for (const { directory, path } of escaping) {
    const mode = (await lstat(directory)).mode & 0o7777
    if (!(mode & 0o200)) await chmod(directory, mode | 0o200)
    try {
      await unlink(path)
    } finally {
      if (!(mode & 0o200)) await chmod(directory, mode)
    }
  }
  return escaping.map((item) => item.relative)
}

async function readOnly(path: Buffer): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    for (const item of await entries(path)) await readOnly(child(path, item.name))
    await chmod(path, 0o555)
  } else {
    await chmod(path, info.mode & 0o111 ? 0o555 : 0o444)
  }
}

async function removeTree(target: string | Buffer): Promise<void> {
  const path = Buffer.from(target)
  const info = await lstatIfPresent(path)
  if (info === undefined) return
  if (info.isDirectory()) {
    await chmod(path, 0o755)
    for (const item of await entries(path)) await removeTree(child(path, item.name))
  }
  await rm(path, { recursive: true, force: true })
}

export async function fetchSource(options: {
  readonly root: string
  readonly repository: string
  readonly revision: string
  readonly baseUrl: URL
  readonly deadlineMs?: number
  readonly maxBytes?: number
  readonly log?: (message: string) => void
}): Promise<string> {
  const { root, repository, revision, baseUrl } = options
  const maxBytes = options.maxBytes ?? sourceMaxBytes
  const dropped = async (path: string): Promise<void> => {
    for (const link of await dropEscapingLinks(path)) {
      options.log?.(`source ${repository}@${revision}: dropped symlink ${displayPath(link)}, which leaves the checkout`)
    }
  }
  const deadline = Date.now() + (options.deadlineMs ?? sourceDeadlineMs)
  const left = (): number => Math.max(1, deadline - Date.now())
  const final = sourcePath(root, repository, revision)
  if ((await statIfPresent(final, { follow: false }))?.isDirectory()) {
    await dropped(final)
    return final
  }
  const protocol = baseUrl.protocol.replace(/:$/u, '')
  if (protocol !== 'https' && protocol !== 'file') throw new Error(`Unsupported source protocol ${protocol}`)
  const scratch = join(root, 'sources', '.tmp', randomUUID())
  const repo = join(scratch, 'repo.git')
  const tree = join(scratch, 'tree')
  try {
    await mkdir(tree, { recursive: true })
    await finished(git(['init', '--quiet', '--bare', repo], { protocol }), 'git init', left())
    const url = new URL(`${repository}.git`, baseUrl.href.endsWith('/') ? baseUrl : new URL(`${baseUrl.href}/`))
    await finished(
      git(['-C', repo, 'fetch', '--quiet', '--depth', '1', '--no-tags', '--no-recurse-submodules', url.href, revision], { protocol }),
      `fetch ${repository}`,
      left(),
      { path: repo, maxBytes },
    )
    const fetched = (await finished(
      git(['-C', repo, 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`], { protocol, stdout: 'pipe' }),
      'rev-parse',
      left(),
    )).trim()
    if (fetched !== revision) throw new Error(`${repository} resolved to ${fetched}, not ${revision}`)
    const tarball = join(scratch, 'tree.tar')
    await finished(git(['-C', repo, 'archive', '--format=tar', `--output=${tarball}`, revision], { protocol }), 'git archive', left(), { path: tarball, maxBytes })
    await removeTree(repo)
    await finished(spawn('tar', ['-x', '-f', tarball, '-C', tree, '--no-same-owner', '--no-same-permissions'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env['PATH'] ?? '' },
      detached: true,
    }), 'tar', left(), { path: tree, maxBytes })
    await rm(tarball, { force: true })
    await dropped(tree)
    for (const item of await entries(Buffer.from(tree))) await readOnly(child(Buffer.from(tree), item.name))
    await mkdir(join(final, '..'), { recursive: true })
    // Renaming a directory needs write access to it, so it closes once in place.
    await rename(tree, final)
    await chmod(final, 0o555)
    return final
  } finally {
    await removeTree(scratch)
  }
}

export async function reconcileSources(options: {
  readonly root: string
  readonly wanted: ReadonlyMap<string, string>
  readonly baseUrl: URL
  readonly log: (message: string) => void
  readonly deadlineMs?: number
  readonly maxBytes?: number
}): Promise<Record<string, SourceReport>> {
  const { root, wanted, baseUrl, log } = options
  const report: Record<string, SourceReport> = {}
  await removeTree(join(root, 'sources', '.tmp'))
  for (const [repository, revision] of wanted) {
    const path = sourcePath(root, repository, revision)
    try {
      await fetchSource({
        root, repository, revision, baseUrl, log,
        ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
        ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      })
      report[repository] = { revision, path, status: 'ready' }
    } catch (error) {
      const reason = error instanceof Error ? error.message.replaceAll(/[\p{C}]/gu, '?').slice(0, 256) : errorName(error)
      log(`source ${repository}@${revision}: missing (${reason})`)
      report[repository] = { revision, path, status: 'missing', reason }
    }
  }
  if (Object.values(report).every((item) => item.status === 'ready')) await pruneSources(root, wanted, log)
  return report
}

async function pruneSources(root: string, wanted: ReadonlyMap<string, string>, log: (message: string) => void): Promise<void> {
  const base = join(root, 'sources')
  const keep = new Set([...wanted].map(([repository, revision]) => sourcePath(root, repository, revision)))
  const list = async (path: string): Promise<string[]> => {
    try {
      return (await readdir(path, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => join(path, item.name))
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return []
      throw error
    }
  }
  for (const owner of await list(base)) {
    if (owner === join(base, '.tmp')) continue
    for (const repository of await list(owner)) {
      for (const revision of await list(repository)) {
        if (keep.has(revision)) continue
        log(`Removing unreferenced source ${revision.slice(base.length + 1)}`)
        await removeTree(revision)
      }
      if (!(await readdir(repository)).length) await rm(repository, { recursive: true })
    }
    if (!(await readdir(owner)).length) await rm(owner, { recursive: true })
  }
}

// Builds the read-only extras tree the deployment links at MODEL_ROOT/extras.
export async function writeExtras(options: {
  readonly catalog: Catalog
  readonly usageDirectory: string | undefined
  readonly root: string | undefined
  readonly output: string
}): Promise<void> {
  const { catalog, usageDirectory, root, output } = options
  const entries = Object.entries(catalog.entries).filter(([, entry]) => entry.enabled !== false && entry.extras !== undefined)
  await mkdir(join(output, 'extras'), { recursive: true })
  if (!entries.length) return
  if (usageDirectory === undefined || root === undefined) throw new Error('Catalog extras need --usage-dir and --root')
  const base = await realpath(usageDirectory)
  for (const [alias, entry] of entries) {
    const directory = join(output, 'extras', alias)
    await mkdir(directory, { recursive: true })
    const usage = entry.extras?.usage
    if (usage !== undefined) {
      const notes = await realpath(join(base, usage.slice('usage/'.length)))
      if (!within(notes, base) || !(await lstat(notes)).isFile()) throw new Error(`Usage notes for ${alias} are not a file in the usage directory`)
      await copyFile(notes, join(directory, 'USAGE.md'))
      await chmod(join(directory, 'USAGE.md'), 0o444)
    }
    for (const repository of entry.extras?.sources ?? []) {
      const revision = catalog.runtimeSources?.[repository]
      if (revision === undefined) throw new Error(`Source ${repository} has no pinned revision`)
      await mkdir(join(directory, 'sources'), { recursive: true })
      try {
        await symlink(sourcePath(root, repository, revision), join(directory, 'sources', repository.split('/')[1] ?? repository))
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error
        throw new Error(`Duplicate source folder for ${alias}`)
      }
    }
  }
}
