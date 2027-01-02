import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

import { catalogSchema, digestOf, split } from '../catalog.ts'
import type { Catalog, Entry, HubFile, ModelFile } from '../catalog.ts'
import { statIfPresent } from '../storage.ts'
import { Sync } from '../sync.ts'
import type { SyncSettings } from '../sync.ts'
import { Watch } from '../transfer.ts'

export const revision = 'a'.repeat(40)
export const nextRevision = 'b'.repeat(40)
export const model = Buffer.from('model-body')
export const digest = (content: string | Uint8Array): string =>
  createHash('sha256').update(content).digest('hex')
export function file(
  path = 'model.bin',
  content: Uint8Array = model,
  overrides: Partial<HubFile> = {},
): HubFile {
  return {
    repository: 'fixture/model',
    revision,
    path,
    target: path,
    size: content.length,
    sha256: digest(content),
    ...overrides,
  }
}

export function entry(files: ModelFile[] = [], overrides: Partial<Entry> = {}): Entry {
  return {
    kind: 'checkpoint',
    files,
    dependencies: [],
    compatibility: 'unverified',
    enabled: true,
    ...overrides,
  }
}

export function catalog(
  entries: Record<string, Entry> = { base: entry([file()]) },
  overrides: Partial<Catalog> = {},
): Catalog {
  return { entries, ...overrides }
}

export async function write(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data)
}

export async function deploy(root: string, value: Catalog): Promise<void> {
  const catalogs = split(value)
  await write(join(root, 'catalog.json'), JSON.stringify(catalogs.consumer))
  await write(join(root, '.state/retained.json'), JSON.stringify(catalogs.retained))
}

interface Reply {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly key: string
  readonly offset: number
}

function respond({ response, offset }: Reply, content: Uint8Array): void {
  const body = content.subarray(offset)
  response.writeHead(offset ? 206 : 200, {
    'Content-Length': body.length,
    ...(offset ? { 'Content-Range': `bytes ${offset}-${content.length - 1}/${content.length}` } : {}),
  })
  response.end(body)
}

interface Request {
  readonly key: string
  readonly offset: number
  readonly authorization: string | undefined
}

export async function fixture(
  t: TestContext,
  intercept?: (reply: Reply) => boolean,
): Promise<{
  root: string
  sibling: (name: string) => string
  stopFirst: (stop: () => Promise<void>) => void
  endpoint: URL
  logs: string[]
  requests: Request[]
  files: Map<string, Uint8Array>
  settings: SyncSettings
}> {
  const sandbox = await mkdtemp(join(tmpdir(), 'local-models-test-'))
  // node:test runs a test's hooks in the order they were added and skips the rest once one fails, so
  // one hook stops what still writes to the directory before removing it.
  const stops: (() => Promise<void>)[] = []
  t.after(async () => {
    for (const stop of stops.reverse()) await stop()
    await rm(sandbox, { recursive: true, force: true })
  })
  const root = join(sandbox, 'root')
  await mkdir(root)
  const files = new Map<string, Uint8Array>([['model.bin', model]])
  const requests: Request[] = []
  const server = createServer((request, response) => {
    const key = decodeURIComponent(request.url?.split('/').at(-1) ?? '')
    const offset = Number(request.headers.range?.match(/^bytes=(\d+)-$/u)?.[1] ?? 0)
    const reply = { request, response, key, offset }
    requests.push({ key, offset, authorization: request.headers.authorization })
    if (intercept?.(reply)) return
    const content = files.get(key)
    if (content) respond(reply, content)
    else response.writeHead(404).end('private detail')
  })
  await new Promise<void>((accept) => {
    server.listen(0, '127.0.0.1', accept)
  })
  stops.push(async () => {
    server.closeAllConnections()
    return new Promise<void>((accept, reject) => {
      server.close((error) => (error ? reject(error) : accept()))
    })
  })
  const address = server.address()
  assert(address !== null && typeof address !== 'string')
  const endpoint = new URL(`http://127.0.0.1:${address.port}`)
  const logs: string[] = []
  const log = (message: string): void => {
    logs.push(message)
  }
  const onStall = (): void => {
    assert.fail('Unexpected stall in fixture')
  }
  const watch = new Watch({ progressMs: 1000, stallMs: 4000, log, onStall })
  return {
    root,
    endpoint,
    files,
    logs,
    requests,
    sibling: (name) => join(sandbox, name),
    stopFirst: (stop) => {
      stops.push(stop)
    },
    settings: { root, hub: { endpoint, token: undefined, offline: false }, watch, log },
  }
}

export type Fixture = Awaited<ReturnType<typeof fixture>>

export async function reconcile(
  f: Fixture,
  value = catalog(),
  options: Partial<SyncSettings> = {},
): Promise<boolean> {
  const sync = await Sync.create(catalogSchema.parse(value), undefined, { ...f.settings, ...options })
  return sync.reconcile({ pruneAfter: true })
}

export async function report(f: Fixture): Promise<{
  complete: boolean
  catalogFingerprint: string
  entries: Record<
    string,
    { status: string; store: string; consumerReady: boolean; reason?: string | undefined }
  >
}> {
  const schema = z.object({
    complete: z.boolean(),
    catalogFingerprint: z.string(),
    entries: z.record(
      z.string(),
      z.object({
        status: z.string(),
        store: z.string(),
        consumerReady: z.boolean(),
        reason: z.string().optional(),
      }),
    ),
  })
  return schema.parse(JSON.parse(await readFile(join(f.root, 'readiness.json'), 'utf8')))
}

export function blob(f: Fixture, spec = file(), area = f.root): string {
  return join(area, 'huggingface', `models--${spec.repository.replace('/', '--')}`, 'blobs', digestOf(spec))
}

export async function exists(path: string): Promise<boolean> {
  return (await statIfPresent(path, { follow: false })) !== undefined
}

interface Result {
  readonly code: number | null
  readonly out: string
  readonly err: string
}

interface RunOptions {
  readonly env?: Record<string, string>
  readonly cwd?: string
  readonly onStderr?: (output: string) => void
  readonly signal?: AbortSignal
}

export async function runCommand(args: readonly string[], options: RunOptions = {}): Promise<Result> {
  const executable = process.env['LOCAL_MODELS_TEST_EXECUTABLE']
  assert(executable !== undefined, 'LOCAL_MODELS_TEST_EXECUTABLE must name the built local-models')
  return new Promise((accept, reject) => {
    const child = spawn(executable, args, {
      env: { PATH: process.env['PATH'], ...options.env },
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.signal ? { signal: options.signal } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      err += chunk
      options.onStderr?.(err)
    })
    child.once('error', (error) => {
      // An abort reports its error at once; the process still has to exit.
      if (options.signal?.aborted !== true) reject(error)
    })
    child.once('close', (code) => {
      accept({ code, out, err })
    })
  })
}

export async function cli(
  f: Fixture,
  args: readonly string[],
  env: Record<string, string> = {},
  options: Omit<RunOptions, 'env'> = {},
): Promise<Result> {
  return runCommand(['--root', f.root, ...args], {
    ...options,
    env: {
      HF_ENDPOINT: f.endpoint.href, LOCAL_MODELS_STAGE_SOCKET: f.sibling('stage.sock'), LOCAL_MODELS_STATE_DIR: f.sibling('state'), ...env,
    },
  })
}

export async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempts = 0; attempts < 200; attempts++) {
    if (await predicate()) return
    await delay(20)
  }
  assert.fail('Fixture condition timed out')
}
