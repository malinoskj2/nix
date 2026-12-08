import { isAbsolute, join, relative } from 'node:path'

export const PACK_ALIAS = 'qwen4-35b-a3b-uncensored'
export const PACK_FILE = 'Qwen4-35B-A3B-Uncensored-NVFP4.basalt'
export const ALIASES = [PACK_ALIAS, 'qwen4-35b-a3b-uncensored-nvme'] as const
export type Alias = typeof ALIASES[number]
export const BOOKING = '26GiB'
export const MAX_MIB = 27 * 1024
export const HEADROOM_MIB = 4096
export const RESERVE_MIB = 6144
export const IDLE_SECONDS = 900
export const ATTRIBUTION_STARTUP_MS = 120000

export function cachedPack(path: string, roots: string): boolean {
  return roots.split(':').some(root => {
    if (!isAbsolute(root)) return false
    const suffix = relative(root, path)
    return suffix !== '' && suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix)
  })
}

export function parseAlias(value: string | undefined): Alias {
  if (value === ALIASES[0] || value === ALIASES[1]) return value
  throw new Error('Expected a configured Basalt A3B alias')
}

export function engineConfig(root: string, alias: Alias, port: number): object {
  return {
    version: 2,
    models: [{
      model: join(root, PACK_ALIAS, PACK_FILE), alias, gpu: '0',
      'max-context': 262144, kv: 'int8', vision: 'dynamic',
      'ple-io': alias === PACK_ALIAS ? 'ram' : 'direct',
    }],
    engine: { drafter: 'dflash2', 'resident-budget-gib': 2, 'vram-reserve-mib': RESERVE_MIB },
    // The outer proxy owns lazy loading and idle teardown, including the lease.
    server: { host: '127.0.0.1', port, lazy: false, 'image-remote-only': true },
  }
}

function quote(word: string): string {
  return `'${word.replaceAll("'", "'\"'\"'")}'`
}

export function proxyConfig(command: readonly string[], key: string, idle = IDLE_SECONDS): object {
  return {
    healthCheckTimeout: 600,
    apiKeys: [key],
    security: { cors: { allowedOrigins: ['http://127.0.0.1:8742', 'http://localhost:8742'] } },
    logToStdout: 'proxy,upstream',
    captureBuffer: 0,
    models: Object.fromEntries(ALIASES.map(alias => [alias, {
      name: alias,
      cmd: [...command, 'load', alias, '${PORT}'].map(quote).join(' '),
      proxy: 'http://127.0.0.1:${PORT}',
      checkEndpoint: '/health',
      ttl: idle,
      unloadTimeout: 30,
    }])),
    groups: { a3b: { members: [...ALIASES], swap: true, exclusive: true } },
  }
}

interface MemorySnapshot {
  readonly memory: readonly [number, number]
  readonly allocations: Readonly<Record<string, number>> | null
}

export function stopReason(snapshot: MemorySnapshot, lease: string, allowMissing = false): string | null {
  if (snapshot.allocations === null) return 'GPU allocation attribution unavailable'
  if (snapshot.memory[0] - snapshot.memory[1] < HEADROOM_MIB) return 'GPU desktop headroom is below 4096 MiB'
  const allocated = snapshot.allocations[lease]
  if (allocated === undefined) return allowMissing ? null : 'GPU attributed lease is missing'
  if (allocated > MAX_MIB) return `Basalt lease uses ${String(allocated)} MiB, above the 27 GiB ceiling`
  return null
}

export function leaseWatchdog(lease: string, started: number): (snapshot: MemorySnapshot, now: number) => string | null {
  let attributed = false
  return (snapshot, now) => {
    if (snapshot.allocations?.[lease] !== undefined) attributed = true
    return stopReason(snapshot, lease, !attributed && now - started < ATTRIBUTION_STARTUP_MS)
  }
}
