import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess, StdioOptions } from 'node:child_process'
import { close, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

type Action = 'run' | 'game' | 'status' | 'decode' | 'encode' | 'serve-telemetry'
const wrappers: Record<Action, string> = {
  run: 'gpu-run', game: 'gpu-game', status: 'gpu-status', decode: 'gpu-decode', encode: 'gpu-encode',
  'serve-telemetry': 'gpu-scheduler-telemetry',
}
const main = fileURLToPath(new URL('./main.ts', import.meta.url))
export const bin = process.env['GPU_TEST_BIN_DIR']
export const shell = process.env['GPU_TEST_SHELL'] ?? '/bin/sh'
export const idle = 'setTimeout(() => {}, 30000)'
export const fs = "const fs = require('node:fs');"

interface RetainedListener {
  path: string
  blockingFd: () => number
  close: () => Promise<void>
}

export async function retainListener(directory: string): Promise<RetainedListener> {
  const native = createRequire(import.meta.url)('./test-listener.node') as {
    duplicate: (fd: number) => number
    setBlocking: (fd: number) => void
  }
  const closeFd = promisify(close)
  await mkdir(directory, { recursive: true })
  const listener = createServer()
  const initial = join(directory, 'activation.sock')
  const path = join(directory, 'telemetry.sock')
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(initial, resolve)
  })
  try {
    // Libuv unlinks its original path on close. The duplicate keeps the
    // renamed socket attached while the fixture restarts the service.
    const handle: unknown = '_handle' in listener ? listener._handle : undefined
    assert.ok(typeof handle === 'object' && handle && 'fd' in handle && typeof handle.fd === 'number')
    await rename(initial, path)
    const fd = native.duplicate(handle.fd)
    return {
      path,
      blockingFd: () => { native.setBlocking(fd); return fd },
      close: () => closeFd(fd),
    }
  } finally {
    await new Promise<void>(resolve => { listener.close(() => { resolve() }) })
  }
}

interface Result {
  code: number | null
  signal: NodeJS.Signals | null
  out: string
  err: string
}

export function launch(
  program: string, args: string[], env: NodeJS.ProcessEnv, extra: number | StdioOptions = [],
): { child: ChildProcess, done: Promise<Result> } {
  const inherited = Array.isArray(extra) ? extra : [extra]
  // libuv 1.53's posix_spawn aborts the parent without an error when a created pipe lands on
  // a stdio index above the pipe's own fd, so only index 3 may create one.
  assert.ok(inherited.slice(1).every(entry => !['pipe', 'overlapped', 'ipc'].includes(String(entry))),
    'pass a FIFO fd instead of a created pipe above stdio index 3')
  const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe', ...inherited] })
  let out = ''
  let err = ''
  assert.ok(child.stdout && child.stderr)
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk })
  const done = new Promise<Result>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => { resolve({ code, signal, out, err }) })
  })
  // A caller may wait for a marker before collecting an error from spawn.
  done.catch(() => undefined)
  return { child, done }
}

export async function limited<T>(promise: Promise<T>, milliseconds = 10000): Promise<T> {
  const stop = new AbortController()
  try {
    return await Promise.race([
      promise,
      delay(milliseconds, undefined, { signal: stop.signal }).then(() => {
        throw new Error(`Timed out after ${milliseconds} ms`)
      }),
    ])
  } finally {
    stop.abort()
  }
}

export interface ObservedJob {
  label: string
  state: 'running' | 'waiting'
  allocated_mib: number
  reason: string | null
  id: string
}

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- Shared test fixture; inference keeps tests in sync with its returned helpers.
export async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'gpu-test-'))
  const directory = join(root, 'leases')
  const probe = join(root, 'nvidia-smi')
  const processes: ReturnType<typeof launch>[] = []
  const release = join(root, 'release')
  const marker = (name: string) => join(root, name)
  const put = (name: string, contents: string) => { writeFileSync(marker(name), contents) }
  const read = (name: string) => readFileSync(marker(name), 'utf8')
  put('memory', '32768, 1000\n')
  put('compute', '')
  await writeFile(probe, `#!${process.execPath}\n${fs}
const args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(marker('probes'))}, args + '\\n');
if (args.includes('query-compute-apps')) process.stdout.write(fs.readFileSync(${JSON.stringify(marker('compute'))}));
else process.stdout.write((args.includes('query-gpu=uuid') ? 'GPU-test, ' : '') + fs.readFileSync(${JSON.stringify(marker('memory'))}, 'utf8'));
`, { mode: 0o700 })
  const env = {
    ...process.env, PATH: `${root}:${process.env['PATH']}`, GPU_SCHEDULER_DIR: directory,
    GPU_LEASE_ID: undefined, AGENT_SANDBOX_INSTANCE: undefined, ORCA_AGENT_SESSION_ID: undefined,
    ORCA_TERMINAL_HANDLE: undefined, ORCA_CLI_COMMAND: undefined,
  }
  t.after(async () => {
    await writeFile(release, '')
    for (const { child, done } of processes) {
      child.kill()
      await limited(done, 3000).catch(async () => {
        child.kill('SIGKILL')
        await limited(done, 1000).catch(() => undefined)
      })
    }
    await rm(root, { recursive: true, force: true })
  })

  const invocation = (action: Action, args: string[]): [string, string[]] => {
    // The installed gpu-encode runs the real game-stream, so tests run its action with a stand-in.
    if (bin && action !== 'encode') return [join(bin, wrappers[action]), args]
    return [process.execPath, [main, action, ...args]]
  }
  const startCli = (action: Action, args: string[], overrides = {}) => {
    const [program, argv] = invocation(action, args)
    const process = launch(program, argv, { ...env, ...overrides })
    processes.push(process)
    return process
  }
  const start = (label: string, options: string[] = [], code = idle, action: Action = 'run') =>
    startCli(action, ['--name', label, ...options, '--', process.execPath, '-e', code])
  const jobs = async (): Promise<ObservedJob[]> => {
    const result = await limited(startCli('status', ['--json']).done)
    assert.equal(result.code, 0, result.err)
    const status: unknown = JSON.parse(result.out)
    assert.ok(typeof status === 'object' && status && 'jobs' in status && Array.isArray(status.jobs))
    return status.jobs as ObservedJob[]
  }
  const wait = async (predicate: (jobs: ObservedJob[]) => unknown): Promise<ObservedJob[]> => {
    const deadline = performance.now() + 8000
    for (;;) {
      const observed = await jobs()
      if (predicate(observed)) return observed
      assert.ok(performance.now() < deadline, `Timed out waiting for leases: ${JSON.stringify(observed)}`)
      await delay(50)
    }
  }
  const activate = (fd: number) => {
    const [program, argv] = invocation('serve-telemetry', [])
    const service = launch(shell, ['-c', 'export LISTEN_PID=$$ LISTEN_FDS=1; exec "$@"', 'activation', program, ...argv], env, fd)
    processes.push(service)
    return service
  }
  let telemetry: ReturnType<typeof launch> | undefined
  const serve = async () => {
    if (telemetry) return
    const listener = await retainListener(directory)
    try {
      telemetry = activate(listener.blockingFd())
    } finally {
      await listener.close()
    }
  }
  const decoder = async (label: string, options: string[] = [], code = idle, telemetryEnabled = true) => {
    if (telemetryEnabled) await serve()
    return start(label, options, code, 'decode')
  }
  // Records the lease and arguments it runs with, as `game-stream encode` would run under it.
  const encodeProgram = join(root, 'game-stream')
  writeFileSync(encodeProgram, `#!${process.execPath}\n${fs}
fs.writeFileSync(${JSON.stringify(marker('encode'))}, JSON.stringify({ lease: process.env.GPU_LEASE_ID, args: process.argv.slice(2) })); ${idle}`, { mode: 0o700 })
  const encoder = async (settings: string, options: string[] = [], origin = 'sandbox-a') => {
    await serve()
    return startCli('encode', [...options, '--', settings], { GPU_ENCODE_PROGRAM: encodeProgram, AGENT_SANDBOX_INSTANCE: origin })
  }
  const pidCode = (name: string) =>
    `${fs} fs.writeFileSync(${JSON.stringify(marker(name))}, String(process.pid)); ${idle}`
  return { root, directory, env, put, read, marker, release, invocation, startCli, start, jobs, wait, activate, serve, decoder, encoder, pidCode, processes }
}
