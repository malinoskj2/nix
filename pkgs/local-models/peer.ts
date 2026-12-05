import { readFile, readlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type { Socket } from 'node:net'

type PeerPid = (fd: number) => unknown
let binding: PeerPid | undefined

function isPeerPid(value: unknown): value is PeerPid {
  return typeof value === 'function'
}

function nativePeerPid(): PeerPid {
  if (binding !== undefined) return binding
  const loaded: unknown = createRequire(import.meta.url)('./peer.node')
  if (typeof loaded !== 'object' || loaded === null || !('peerPid' in loaded) || !isPeerPid(loaded.peerPid)) {
    throw new Error('local-models peer credential binding is unavailable')
  }
  binding = loaded.peerPid
  return binding
}

export function peerPid(socket: Socket): number {
  // Node does not expose SO_PEERCRED or the accepted socket's descriptor publicly.
  const handle: unknown = '_handle' in socket ? socket._handle : undefined
  if (typeof handle !== 'object' || handle === null || !('fd' in handle) || typeof handle.fd !== 'number' || handle.fd < 0) {
    throw new Error('Unix socket descriptor is unavailable')
  }
  const pid = nativePeerPid()(handle.fd)
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('Invalid Unix socket peer PID')
  return pid
}

export interface Caller {
  // Limits are kept per key; a process can't choose its key, since the kernel reports its PID.
  readonly key: string
  readonly label: string
}

const containerId = /(?:docker-|\/docker\/)([0-9a-f]{64})/u

export async function callerOf(pid: number, procRoot = '/proc'): Promise<Caller> {
  const cgroups = await readFile(`${procRoot}/${pid}/cgroup`, 'utf8')
  const container = containerId.exec(cgroups)?.[1]
  if (container !== undefined) return { key: `container:${container}`, label: `sandbox container ${container.slice(0, 12)}` }
  const namespace = await readlink(`${procRoot}/${pid}/ns/pid`)
  if (namespace === await readlink(`${procRoot}/self/ns/pid`)) return { key: 'host', label: 'the host' }
  return { key: `pidns:${namespace}`, label: `PID namespace ${namespace}` }
}

export async function identifyPeer(socket: Socket): Promise<Caller> {
  return callerOf(peerPid(socket))
}
