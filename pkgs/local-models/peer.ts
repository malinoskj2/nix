import { close } from 'node:fs'
import { readFile, readlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type { Socket } from 'node:net'
import { promisify } from 'node:util'
import { z } from 'zod'

const credentialsSchema = z.object({
  pid: z.number().int().positive(),
  uid: z.number().int().nonnegative(),
  pidfd: z.number().int().nonnegative(),
})
export type PeerCredentials = z.infer<typeof credentialsSchema>

type ReadCredentials = (fd: number) => unknown
let binding: ReadCredentials | undefined

function isReadCredentials(value: unknown): value is ReadCredentials {
  return typeof value === 'function'
}

function nativeCredentials(): ReadCredentials {
  if (binding !== undefined) return binding
  const loaded: unknown = createRequire(import.meta.url)('./peer.node')
  if (typeof loaded !== 'object' || loaded === null || !('peerCredentials' in loaded) || !isReadCredentials(loaded.peerCredentials)) {
    throw new Error('local-models peer credential binding is unavailable')
  }
  binding = loaded.peerCredentials
  return binding
}

// The caller owns the returned pidfd and must close it.
export function peerCredentials(socket: Socket): PeerCredentials {
  // Node does not expose SO_PEERCRED or the accepted socket's descriptor publicly.
  const handle: unknown = '_handle' in socket ? socket._handle : undefined
  if (typeof handle !== 'object' || handle === null || !('fd' in handle) || typeof handle.fd !== 'number' || handle.fd < 0) {
    throw new Error('Unix socket descriptor is unavailable')
  }
  const raw = nativeCredentials()(handle.fd)
  const parsed = credentialsSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const pidfd: unknown = typeof raw === 'object' && raw !== null && 'pidfd' in raw ? raw.pidfd : undefined
  if (typeof pidfd === 'number' && pidfd >= 0) close(pidfd, () => undefined)
  throw new TypeError('Invalid Unix socket peer credentials')
}

export interface Caller {
  // Limits are kept per key; a process can't choose its key, since the kernel reports its PID.
  readonly key: string
  readonly label: string
}

export const hostCaller = 'host'
const containerId = /(?:docker-|\/docker\/)([0-9a-f]{64})/u

export async function callerOf(pid: number, procRoot = '/proc'): Promise<Caller> {
  const cgroups = await readFile(`${procRoot}/${pid}/cgroup`, 'utf8')
  const container = containerId.exec(cgroups)?.[1]
  if (container !== undefined) return { key: `container:${container}`, label: `sandbox container ${container.slice(0, 12)}` }
  const namespace = await readlink(`${procRoot}/${pid}/ns/pid`)
  if (namespace === await readlink(`${procRoot}/self/ns/pid`)) return { key: hostCaller, label: 'the host' }
  return { key: `pidns:${namespace}`, label: `PID namespace ${namespace}` }
}

// The PID a pidfd pins, or -1 once that process has been reaped.
export async function pidfdPid(pidfd: number, procRoot = '/proc'): Promise<number> {
  const info = await readFile(`${procRoot}/self/fdinfo/${pidfd}`, 'utf8')
  const pid = Number(/^Pid:\s*(-?\d+)$/mu.exec(info)?.[1])
  if (!Number.isSafeInteger(pid)) throw new TypeError('pidfd reports no PID')
  return pid
}

// The peer's process is read through its PID only while its pidfd shows that PID still names it.
export async function verifiedCaller(credentials: PeerCredentials, procRoot = '/proc'): Promise<Caller> {
  const { pid, uid, pidfd } = credentials
  const euid = process.geteuid?.()
  if (uid !== euid) throw new Error(`the peer runs as uid ${uid}, not ${String(euid)}`)
  if (await pidfdPid(pidfd, procRoot) !== pid) throw new Error('the peer exited before it could be identified')
  const caller = await callerOf(pid, procRoot)
  if (await pidfdPid(pidfd, procRoot) !== pid) throw new Error('the peer exited while it was being identified')
  return caller
}

export async function identifyPeer(socket: Socket): Promise<Caller> {
  const credentials = peerCredentials(socket)
  try {
    return await verifiedCaller(credentials)
  } finally {
    await promisify(close)(credentials.pidfd)
  }
}
