import { spawn } from 'node:child_process'
import type { ChildProcess, StdioOptions } from 'node:child_process'
import { close, readdirSync, readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { linux } from './linux.ts'

export type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'
const queuedStop = {
  SIGINT: () => { process.exit(130) },
  SIGTERM: () => { process.exit(143) },
}
const stopSignals: readonly StopSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
const closePidfd = promisify(close)

interface Workload {
  command: readonly [string, ...string[]]
  fd: number
  lease: string
  killAfter?: number | undefined
  watch?: (options: { signal: AbortSignal, onProbe: (pid: number | undefined) => void }) => Promise<string | null>
}

export async function supervise({ command, fd, lease, killAfter, watch }: Workload): Promise<{ code: number, stopped: string | null }> {
  linux.subreaper()
  const stdio: StdioOptions = ['inherit', 'inherit', 'inherit']
  stdio[fd] = fd
  const child = spawn(command[0], command.slice(1), {
    detached: true,
    env: { ...process.env, GPU_LEASE_ID: lease },
    stdio,
  })
  const completion = childExit(child)
  const pid = child.pid
  if (pid === undefined) return { code: await completion, stopped: null }
  const groupPidfd = linux.openPidfd(pid)

  let rootExited = false
  let wake: AbortController | undefined
  const result = completion.finally(() => { rootExited = true; wake?.abort() })
  void result.catch(() => undefined)
  let probe: number | undefined
  let killAt = Infinity
  let stopped: string | null = null
  let signalErrorReported = false
  const adopted = () => children(process.pid).filter(child => (rootExited || child !== pid) && child !== probe)
  const reportSignalFailure = (target: string, error: unknown): void => {
    // A failed signal must not release the live workload's reservation.
    if (signalErrorReported) return
    signalErrorReported = true
    process.stderr.write(`gpu-run: could not signal workload ${target}: ${String(error)}\n`)
  }
  const signalChild = (child: number, signal: StopSignal | 'SIGKILL', group = 0, parent = 0): void => {
    try {
      linux.signalChild(child, constants.signals[signal], group, parent)
    } catch (error) {
      reportSignalFailure(`child ${child}`, error)
    }
  }
  const forwardToGroup = (signal: StopSignal): void => {
    try {
      if (groupPidfd >= 0 && linux.signalGroup(groupPidfd, constants.signals[signal])) return
    } catch (error) {
      reportSignalFailure(`group ${pid}`, error)
    }
    if (!rootExited && linux.childAlive(pid)) {
      try { kill(-pid, signal) } catch { signalChild(pid, signal) }
    } else {
      // Older kernels lack group pidfd signaling. Send through individual
      // pidfds, rechecking lineage and group membership before each delivery.
      const groupTree = adopted().map(child => ({ child, parent: process.pid }))
      for (const { child: parent } of groupTree) {
        for (const child of children(parent)) groupTree.push({ child, parent })
      }
      for (const { child, parent } of groupTree.reverse()) signalChild(child, signal, pid, parent)
    }
  }
  const forward = (signal: StopSignal): void => {
    forwardToGroup(signal)
    if (killAfter !== undefined && killAt === Infinity) killAt = performance.now() + killAfter * 1000
    wake?.abort()
  }
  const restore = forwardStops(forward)
  const abortWork = (): void => { killAt = performance.now(); wake?.abort() }
  process.off('disconnect', queuedStop.SIGTERM)
  if (process.channel) process.once('disconnect', abortWork)
  let sample: { abort: AbortController, done: Promise<void> } | undefined
  let nextSample = performance.now() + 2000
  const onProbe = (pid: number | undefined): void => { probe = pid }
  const startSample = (): void => {
    if (!watch) return
    const abort = new AbortController()
    const done = watch({ signal: abort.signal, onProbe }).then(async reason => {
      if (!reason || abort.signal.aborted) return
      if (!rootExited && !linux.childAlive(pid)) await result
      if (abort.signal.aborted || (rootExited && linux.reap(-1))) return
      forward('SIGTERM')
      stopped = reason
    }).catch(() => {
      // Failed or cancelled sampling is retried only while the workload is alive.
    }).finally(() => {
      sample = undefined
      nextSample = performance.now() + 2000
    })
    sample = { abort, done }
  }

  const escalate = (): void => {
    // Only kill direct children. Orphans become direct children of this subreaper,
    // including any spawned during an earlier pass. Telemetry belongs to libuv.
    const children = adopted()
    if (!rootExited) signalChild(pid, 'SIGKILL')
    for (const child of children) signalChild(child, 'SIGKILL')
  }

  const reapWorkload = (): boolean => {
    if (rootExited && probe === undefined) return linux.reap(-1)
    const children = adopted()
    if (rootExited && children.length === 0) sample?.abort.abort()
    for (const child of children) linux.reap(child)
    return false
  }

  const waitTick = async (now: number): Promise<void> => {
    const nextWatch = watch && !sample && !stopped ? nextSample : Infinity
    const tick = rootExited || now >= killAt ? 25 : Math.max(1, Math.min(250, killAt - now, nextWatch - now))
    const { signal } = wake = new AbortController()
    await delay(tick, undefined, { signal }).catch((error: unknown) => {
      if (!signal.aborted) throw error
    })
  }

  try {
    for (;;) {
      const now = performance.now()
      if (now >= killAt) escalate()
      if (reapWorkload()) break
      if (!sample && !stopped && now >= nextSample) startSample()
      await waitTick(now)
    }
    return { code: await result, stopped }
  } finally {
    sample?.abort.abort()
    await sample?.done
    process.off('disconnect', abortWork)
    restore()
    if (groupPidfd >= 0) await closePidfd(groupPidfd)
  }
}

export function handleQueuedStops(): void {
  process.on('SIGINT', queuedStop.SIGINT)
  process.on('SIGTERM', queuedStop.SIGTERM)
  if (process.channel) {
    process.once('disconnect', queuedStop.SIGTERM)
    process.channel.unref()
  }
}

export function forwardStops(forward: (signal: StopSignal) => void): () => void {
  process.off('SIGINT', queuedStop.SIGINT)
  process.off('SIGTERM', queuedStop.SIGTERM)
  for (const signal of stopSignals) process.on(signal, forward)
  return () => {
    for (const signal of stopSignals) process.off(signal, forward)
    handleQueuedStops()
  }
}

export function childExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1))
    })
  })
}

export function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch (error) {
    if (!isErrno(error, 'ESRCH')) throw error
  }
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function children(parent: number): number[] {
  const directory = `/proc/${parent}/task`
  try {
    return readdirSync(directory).flatMap(task => {
      try {
        const members = readFileSync(`${directory}/${task}/children`, 'utf8').trim()
        return members ? members.split(/\s+/u).map(Number) : []
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return []
        throw error
      }
    })
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return []
    throw error
  }
}
