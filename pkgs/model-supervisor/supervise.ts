import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { close, readdirSync, readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { linux } from './linux.ts'

type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'
const stopSignals: readonly StopSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
const closePidfd = promisify(close)

interface Workload {
  command: readonly [string, ...string[]]
  killAfter?: number | undefined
}

export async function supervise({ command, killAfter }: Workload): Promise<number> {
  linux.subreaper()
  const child = spawn(command[0], command.slice(1), {
    detached: true,
    stdio: 'inherit',
  })
  const completion = childExit(child)
  const pid = child.pid
  if (pid === undefined) return completion
  const groupPidfd = linux.openPidfd(pid)

  let rootExited = false
  let wake: AbortController | undefined
  const result = completion.finally(() => { rootExited = true; wake?.abort() })
  void result.catch(() => undefined)
  let killAt = Infinity
  let signalErrorReported = false
  const adopted = () => children(process.pid).filter(child => rootExited || child !== pid)
  const reportSignalFailure = (target: string, error: unknown): void => {
    if (signalErrorReported) return
    signalErrorReported = true
    process.stderr.write(`model supervisor: could not signal workload ${target}: ${String(error)}\n`)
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
  for (const signal of stopSignals) process.on(signal, forward)
  const abortWork = (): void => { killAt = performance.now(); wake?.abort() }
  if (process.channel) process.once('disconnect', abortWork)

  const escalate = (): void => {
    // Only kill direct children. Orphans become direct children of this subreaper,
    // including any spawned during an earlier pass.
    const children = adopted()
    if (!rootExited) signalChild(pid, 'SIGKILL')
    for (const child of children) signalChild(child, 'SIGKILL')
  }

  const reapWorkload = (): boolean => {
    if (rootExited) return linux.reap(-1)
    const children = adopted()
    for (const child of children) linux.reap(child)
    return false
  }

  const waitTick = async (now: number): Promise<void> => {
    const tick = rootExited || now >= killAt ? 25 : Math.max(1, Math.min(250, killAt - now))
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
      await waitTick(now)
    }
    return await result
  } finally {
    process.off('disconnect', abortWork)
    for (const signal of stopSignals) process.off(signal, forward)
    if (groupPidfd >= 0) await closePidfd(groupPidfd)
  }
}

function childExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1))
    })
  })
}

function kill(pid: number, signal: NodeJS.Signals): void {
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
