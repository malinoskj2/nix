import { createRequire } from 'node:module'

interface Linux {
  subreaper: () => void
  reap: (pid: number) => boolean
  childAlive: (pid: number) => boolean
  openPidfd: (pid: number) => number
  signalGroup: (fd: number, signal: number) => boolean
  signalChild: (pid: number, signal: number, group: number, parent: number) => void
}

// Node has no API for adopting and reaping detached children.
export const linux = createRequire(import.meta.url)('./linux.node') as Linux
