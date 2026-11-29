import { createRequire } from 'node:module'

interface Linux {
  lockFile: (fd: number, lock: boolean) => boolean
  realtimeNs: () => bigint
  subreaper: () => void
  reap: (pid: number) => boolean
  childAlive: (pid: number) => boolean
  openPidfd: (pid: number) => number
  signalGroup: (fd: number, signal: number) => boolean
  signalChild: (pid: number, signal: number, group: number, parent: number) => void
  peerClosed: (fd: number) => boolean
  execPath: (command: readonly [string, ...string[]], inheritedFds: number[]) => never
}

// Node has no API for flock or adopting and reaping detached children.
export const linux = createRequire(import.meta.url)('./linux.node') as Linux
