import { spawn } from 'node:child_process'
import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

import { transferLine } from './staging.ts'
import { duration, human } from './transfer.ts'

export interface ModelFile {
  readonly path: string
  readonly size: number
}

export async function modelFiles(path: string, seen = new Set<string>()): Promise<ModelFile[]> {
  const info = await stat(path, { bigint: true }).catch(() => undefined)
  if (info === undefined) return []
  const id = `${info.dev}:${info.ino}`
  if (seen.has(id)) return []
  seen.add(id)
  if (info.isFile()) return [{ path: await realpath(path), size: Number(info.size) }]
  if (!info.isDirectory()) return []
  const files: ModelFile[] = []
  for (const name of (await readdir(path).catch(() => [])).sort((a, b) => a.localeCompare(b))) files.push(...await modelFiles(join(path, name), seen))
  return files
}

export type Residency = (paths: readonly string[]) => Promise<ReadonlyMap<string, number>> | ReadonlyMap<string, number>

const fincoreSchema = z.object({ fincore: z.array(z.object({ res: z.coerce.number(), file: z.string() })) })

// Page-cache residency counts pages a loader brought in through read() and mmap alike.
export const fincore: Residency = async paths => {
  const resident = new Map<string, number>()
  for (let offset = 0; offset < paths.length; offset += 256) {
    const batch = paths.slice(offset, offset + 256)
    const output = await new Promise<string>(accept => {
      const child = spawn('fincore', ['--json', '--bytes', '--output', 'RES,FILE', '--', ...batch], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      let text = ''
      child.stdout.setEncoding('utf8').on('data', (data: string) => { text += data })
      child.once('error', () => { accept('') })
      child.once('close', () => { accept(text) })
    })
    try {
      for (const { res, file } of fincoreSchema.parse(JSON.parse(output)).fincore) resident.set(file, res)
    } catch {
      continue
    }
  }
  return resident
}

export type Positions = (root: number, paths: ReadonlySet<string>) => Promise<ReadonlyMap<string, number>>

async function processTree(root: number): Promise<number[]> {
  const children = new Map<number, number[]>()
  for (const name of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/u.test(name)) continue
    const line = await readFile(`/proc/${name}/stat`, 'utf8').catch(() => '')
    const parent = Number(line.slice(line.lastIndexOf(')') + 2).split(' ')[1])
    if (Number.isSafeInteger(parent)) children.set(parent, [...children.get(parent) ?? [], Number(name)])
  }
  const tree = [root]
  // Array iteration visits the children appended while it runs.
  for (const pid of tree) tree.push(...children.get(pid) ?? [])
  return tree
}

// Offsets of open model files in the command's processes count sequential reads whose pages were since reclaimed.
export const filePositions: Positions = async (root, paths) => {
  const positions = new Map<string, number>()
  for (const pid of await processTree(root)) {
    for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [])) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')
      if (!paths.has(target)) continue
      const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, 'utf8').catch(() => '')
      const position = Number(/^pos:\s*(\d+)/mu.exec(info)?.[1] ?? 0)
      positions.set(target, Math.max(positions.get(target) ?? 0, position))
    }
  }
  return positions
}

export interface LoadModel {
  readonly label: string
  readonly files: readonly ModelFile[]
}

// Sampling more often than reporting catches pages before reclaim drops them.
const sampleMs = 5000

interface Sample {
  readonly at: number
  readonly bytes: number
}

export class LoadProgress {
  readonly #files: readonly ModelFile[]
  readonly #total: number
  readonly #label: string
  readonly #log: (message: string) => void
  readonly #residency: Residency
  readonly #positions: Positions
  #pid: number | undefined
  readonly #intervalMs: number
  readonly #high = new Map<string, number>()
  #active: Sample | undefined
  #last: Sample | undefined
  #idleSince: number | undefined
  #nextIdleReport = 0
  #reported = 0
  #done = false

  constructor(models: readonly LoadModel[], options: {
    readonly log: (message: string) => void
    readonly intervalMs: number
    readonly residency?: Residency
    readonly positions?: Positions
  }) {
    const unique = new Map<string, ModelFile>()
    for (const file of models.flatMap(model => model.files)) unique.set(file.path, file)
    this.#files = [...unique.values()]
    this.#total = this.#files.reduce((sum, file) => sum + file.size, 0)
    this.#label = models.map(model => model.label).join(', ')
    this.#log = options.log
    this.#residency = options.residency ?? fincore
    this.#positions = options.positions ?? filePositions
    this.#intervalMs = options.intervalMs
  }

  get done(): boolean {
    return this.#done
  }

  track(pid: number | undefined): void {
    this.#pid = pid
  }

  async #read(): Promise<number> {
    const paths = this.#files.map(file => file.path)
    const resident = await this.#residency(paths)
    const positions = this.#pid === undefined ? new Map<string, number>() : await this.#positions(this.#pid, new Set(paths))
    let bytes = 0
    for (const file of this.#files) {
      const seen = Math.max(resident.get(file.path) ?? 0, positions.get(file.path) ?? 0)
      const high = Math.min(file.size, Math.max(this.#high.get(file.path) ?? 0, seen))
      this.#high.set(file.path, high)
      bytes += high
    }
    return bytes
  }

  // Residency only shows what reached memory, not what the command did with it, so the lines say so.
  async begin(now = Date.now()): Promise<void> {
    const bytes = await this.#read()
    this.#last = { at: now, bytes }
    this.#active = this.#last
    this.#reported = now
    const loading = `local-models: loading ${this.#label}: ${human(this.#total)} in ${this.#files.length} files`
    if (bytes >= this.#total) {
      this.#done = true
      this.#log(`${loading}, all already in page cache, so there is no storage progress to report`)
      return
    }
    const cached = bytes > 0 ? `, ${human(bytes)} already in page cache` : ''
    this.#log(`${loading}${cached}; progress every ${duration(this.#intervalMs)}`)
  }

  #finish(now: number): void {
    this.#done = true
    const started = this.#active?.at ?? now
    this.#log(`local-models: all ${human(this.#total)} of ${this.#label} reached memory after ${duration(now - started)}` +
      ' (estimate; the command may still be loading it)')
  }

  async sample(now = Date.now()): Promise<void> {
    if (this.#done || this.#last === undefined) return
    const bytes = await this.#read()
    const last = this.#last
    this.#last = { at: now, bytes }
    // Residency counts whole pages, so a file can read a few bytes short of its size.
    if (bytes >= this.#total - 4096 * this.#files.length) {
      this.#finish(now)
      return
    }
    if (bytes > last.bytes) {
      if (this.#idleSince !== undefined) this.#active = last
      this.#idleSince = undefined
      this.#nextIdleReport = 0
      if (now - this.#reported < this.#intervalMs) return
      this.#reported = now
      const active = this.#active ?? last
      const rate = (bytes - active.bytes) / Math.max(1, (now - active.at) / 1000)
      this.#log(`local-models: ${this.#label} in page cache or read: ${transferLine(bytes, this.#total, rate)} (estimate)`)
      return
    }
    this.#idleSince ??= last.at
    const idle = now - this.#idleSince
    if (idle >= 2 * this.#intervalMs && idle >= this.#nextIdleReport) {
      this.#nextIdleReport = Math.max(2 * this.#intervalMs, idle) * 2
      this.#reported = now
      this.#log(`local-models: nothing more of ${this.#label} reached memory for ${duration(idle)}; ${human(bytes)} of ${human(this.#total)} so far`)
    }
  }

  watch(): () => void {
    let stopped = false
    let pending = Promise.resolve()
    const timer = setInterval(() => {
      pending = pending.then(async () => {
        if (!stopped) await this.sample()
        if (this.#done) clearInterval(timer)
      }).catch(() => undefined)
    }, Math.min(this.#intervalMs, sampleMs))
    timer.unref()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }
}
