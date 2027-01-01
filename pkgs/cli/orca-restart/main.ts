import { accessSync, constants, existsSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { errorCode, main, spawnRun, type Deps, type ProcReader } from './orca-restart.ts'

// A process that exits, or is not ours, is reported as absent rather than as an error.
const GONE = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'ENOTDIR'])

function gone(error: unknown): boolean {
  return GONE.has(errorCode(error) ?? '')
}

function read(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (gone(error)) return null
    throw error
  }
}

function link(path: string): string | null {
  try {
    return readlinkSync(path)
  } catch (error) {
    if (gone(error)) return null
    throw error
  }
}

// Fields after the parenthesised command name, which may itself hold spaces and parentheses.
function statFields(pid: number): string[] | null {
  const stat = read(`/proc/${pid}/stat`)
  if (stat === null) return null
  const end = stat.lastIndexOf(')')
  return end === -1 ? null : stat.slice(end + 2).split(' ')
}

const proc: ProcReader = {
  parent: (pid) => {
    const ppid = Number(statFields(pid)?.[1])
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null
  },
  cwd: (pid) => link(`/proc/${pid}/cwd`),
  comm: (pid) => read(`/proc/${pid}/comm`)?.trim() ?? null,
  exe: (pid) => link(`/proc/${pid}/exe`),
  startTime: (pid) => {
    const fields = statFields(pid)
    // A zombie has exited; only its parent's wait is left.
    if (fields === null || fields[0] === 'Z') return null
    return fields[19] ?? null
  },
  environ: (pid) => {
    const raw = read(`/proc/${pid}/environ`)
    if (raw === null) return null
    const env: Record<string, string> = {}
    for (const entry of raw.split('\0')) {
      const eq = entry.indexOf('=')
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1)
    }
    return env
  },
  unit: (pid) => {
    const cgroup = read(`/proc/${pid}/cgroup`)
    const path = cgroup
      ?.split('\n')
      .find((line) => line.startsWith('0::'))
      ?.slice(3)
    const last = path?.split('/').pop()
    return last !== undefined && /\.(?:service|scope)$/.test(last) ? last : null
  },
}

const user = userInfo()
const deps: Deps = {
  env: process.env,
  pid: process.pid,
  uid: user.uid,
  username: user.username,
  home: homedir(),
  execPath: process.execPath,
  scriptPath: fileURLToPath(import.meta.url),
  run: spawnRun,
  sleep: async (ms) => {
    await delay(ms)
  },
  now: () => Date.now(),
  exists: (path) => existsSync(path),
  isExecutable: (path) => {
    try {
      accessSync(path, constants.X_OK)
      return true
    } catch (error) {
      if (gone(error)) return false
      throw error
    }
  },
  isTTY: () => process.stdin.isTTY && process.stdout.isTTY,
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal)
      return true
    } catch (error) {
      if (gone(error)) return false
      throw error
    }
  },
  proc,
  out: (text) => {
    process.stdout.write(text)
  },
  err: (text) => {
    process.stderr.write(text)
  },
}

process.exitCode = await main(process.argv.slice(2), deps)
