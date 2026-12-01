import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { X_OK } from 'node:constants'
import { accessSync, statSync } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { constants } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import type { Settings } from './settings.ts'

interface Linux {
  lockFile: (fd: number, lock: boolean) => boolean
  guardParent: (expected: number, mergeOutput: boolean) => void
  execPath: (command: readonly [string, ...string[]], inheritedFds: number[]) => never
}

// Node has no flock, parent-death signal or exec with inherited descriptors.
export const linux = createRequire(import.meta.url)('./linux.node') as Linux

export type Command = readonly [string, ...string[]]

export function replaceProcess(command: Command, extraFds: number[] = []): never {
  return linux.execPath(command, [0, 1, 2, ...extraFds])
}

export const launcher = process.execPath
export const cli = fileURLToPath(new URL('./main.mjs', import.meta.url))

export function guarded(command: Command, flags: { lock?: boolean; ownChild?: boolean; mergeOutput?: boolean } = {}): Command {
  return [
    launcher, cli, 'guard',
    ...(flags.ownChild ? ['--parent', String(process.pid)] : []),
    ...(flags.mergeOutput ? ['--merge-output'] : []),
    ...(flags.lock ? ['--strata-lock'] : []),
    '--', ...command,
  ]
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

export function which(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const paths = command.includes('/') ? [command] :
    (env['PATH'] ?? '/bin:/usr/bin').split(':').map(path => resolve(path, command))
  for (const path of paths) {
    try {
      accessSync(path, X_OK)
      if (statSync(path).isFile()) return path
    } catch {
      continue
    }
  }
  return undefined
}

export function requireCommands(env: NodeJS.ProcessEnv, ...commands: string[]): void {
  for (const command of commands) {
    if (!which(command, env)) throw new Error(`Missing ${command}; deploy the qwen-prompt Nix package first`)
  }
}

export async function lockFile(path: string, options: { waiting?: () => void; signal?: AbortSignal | undefined } = {}): Promise<FileHandle> {
  const file = await open(path, 'a+', 0o600)
  try {
    options.signal?.throwIfAborted()
    if (!linux.lockFile(file.fd, true)) {
      options.waiting?.()
      do {
        await delay(100, undefined, options.signal ? { signal: options.signal } : undefined)
      } while (!linux.lockFile(file.fd, true))
    }
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

export async function holdStrataLock(config: Settings): Promise<FileHandle> {
  await mkdir(config.cache, { recursive: true })
  return lockFile(join(config.cache, 'serve.lock'), {
    waiting: () => process.stderr.write('Waiting for another Flash-Next to unload ...\n'),
  })
}

export async function guard(config: Settings, args: readonly string[]): Promise<never> {
  const split = args.indexOf('--')
  const flags = split < 0 ? args.slice(0, args[0] === '--strata-lock' ? 1 : 0) : args.slice(0, split)
  const [program, ...argv] = args.slice(split < 0 ? flags.length : split + 1)
  if (!program) throw new Error('Expected a command')
  if ((program === 'llama-server' || program === 'strata-server') && !config.lease) {
    throw new Error('The Qwen server requires a GPU reservation')
  }
  if (program === 'strata-server' && argv.includes('--config')) delete process.env['STRATA_API_KEY']
  const parent = flags.indexOf('--parent')
  linux.guardParent(parent < 0 ? 0 : Number(flags[parent + 1]), flags.includes('--merge-output'))
  if (!flags.includes('--strata-lock')) return replaceProcess([program, ...argv])
  const reservation = await holdStrataLock(config)
  try {
    return replaceProcess([program, ...argv], [reservation.fd])
  } finally {
    await reservation.close()
  }
}

export interface Workload {
  child: ChildProcess
  result: Promise<number>
  exited: () => boolean
}

export function start([program, ...argv]: Command, options: SpawnOptions): Workload {
  const child = spawn(program, argv, options)
  let done = false
  const result = new Promise<number>((fulfill, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => fulfill(code ?? (256 - constants.signals[signal ?? 'SIGTERM'])))
  }).finally(() => { done = true })
  // A startup error can arrive before its owner reaches the wait.
  void result.catch(() => undefined)
  return { child, result, exited: () => done }
}

export function send(work: Workload, signal: NodeJS.Signals, group: boolean): void {
  const pid = work.child.pid
  if (pid === undefined) return
  try {
    process.kill(group ? -pid : pid, signal)
  } catch (error) {
    if (!hasCode(error, 'ESRCH')) throw error
  }
}

export async function stop(work: Workload, grace: number, group: boolean): Promise<void> {
  if (!group && work.exited()) return
  send(work, 'SIGTERM', group)
  const timer = new AbortController()
  try {
    await Promise.race([work.result.catch(() => undefined), delay(grace * 1000, undefined, { signal: timer.signal })])
  } finally {
    timer.abort()
    if (group || !work.exited()) send(work, 'SIGKILL', group)
    await work.result.catch(() => undefined)
  }
}

export async function waitFor<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((fulfill, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void result.then(fulfill, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function deadline(seconds: number): { signal: AbortSignal; close: () => void } {
  const controller = new AbortController()
  const end = performance.now() + seconds * 1000
  let timer: NodeJS.Timeout | undefined
  const expire = () => {
    const remaining = end - performance.now()
    if (remaining <= 0) controller.abort(new Error('Execution deadline expired'))
    else timer = setTimeout(expire, Math.min(2147483647, Math.ceil(remaining))).unref()
  }
  expire()
  return { signal: controller.signal, close: () => clearTimeout(timer) }
}
