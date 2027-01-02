import { isAbsolute, join, relative } from 'node:path'

export const PACK_ALIAS = 'qwen4-35b-a3b-uncensored'
export const PACK_FILE = 'Qwen4-35B-A3B-Uncensored-NVFP4.basalt'
export const PACK_SIZE = 46795561695
export const AKTOR_ALIAS = 'qwen4-35b-a3b-aktor'
export const AKTOR_RAM_ALIAS = 'qwen4-35b-a3b-aktor-ram'
export const NVME_12G_ALIAS = 'qwen4-35b-a3b-uncensored-nvme-12g'
export const AKTOR_12G_ALIAS = 'qwen4-35b-a3b-aktor-12g'
export const AKTOR_PACK_ALIAS = 'qwen4-35b-a3b-aktor-bq6k'
export const AKTOR_PACK_FILE = 'Qwen4-35B-A3B-NVFP4.basalt'
export const AKTOR_PACK_SIZE = 46176596756
export const AKTOR_PROFILE_FILE = 'qwen4exp-40x256.prof'
export const MUSE_ALIAS = 'muse-glimmer-1.5'
export const MUSE_PACK_ALIAS = 'muse-glimmer-1.5-30b'
export const MUSE_PACK_FILE = 'Muse-Glimmer-1.5-30B-NVFP4.basalt'
export const MUSE_PACK_SIZE = 19307681408
export const MUSE_UNCENSORED_ALIAS = 'muse-glimmer-1.5-uncensored'
export const MUSE_UNCENSORED_PACK_ALIAS = 'muse-glimmer-1.5-30b-uncensored'
export const MUSE_UNCENSORED_PACK_FILE = 'Muse-Glimmer-1.5-30B-NVFP4-Uncensored.basalt'
export const MUSE_UNCENSORED_PACK_SIZE = 19307681277
// Half the model's 1M context: int8 KV takes 6.9 KiB a position, and the engine refuses to start unless the VRAM left
// beside the weights holds one conversation of this length (3.5 GiB). The running requests share that VRAM.
export const MUSE_CONTEXT = 524288
export const ALIASES = [PACK_ALIAS, 'qwen4-35b-a3b-uncensored-nvme', AKTOR_ALIAS, AKTOR_RAM_ALIAS, NVME_12G_ALIAS, AKTOR_12G_ALIAS, MUSE_ALIAS, MUSE_UNCENSORED_ALIAS] as const
export type Alias = typeof ALIASES[number]
type AktorAlias = typeof AKTOR_ALIAS | typeof AKTOR_RAM_ALIAS | typeof AKTOR_12G_ALIAS
type MuseAlias = typeof MUSE_ALIAS | typeof MUSE_UNCENSORED_ALIAS

export function isAktor(alias: Alias): alias is AktorAlias {
  return alias === AKTOR_ALIAS || alias === AKTOR_RAM_ALIAS || alias === AKTOR_12G_ALIAS
}

// The 12G aliases keep this many NVFP4 expert slots (about 1.69 MiB each) on the GPU and compute the rest on the CPU
// pool, so the engine peaks near 12 GiB with one request at full context: 4.5 GiB of other weights and drafter, 2.75 GiB of int8 KV,
// about 1.25 GiB of context, graphs and scratch, and 3.4 GiB of experts. An exact count is never trimmed: a start that
// can't fit it fails.
export const EXPERT_SLOTS_12G = 2048
const LOW_VRAM = { 'expert-cache': EXPERT_SLOTS_12G, 'prefill-cpu-share': 0 }

// The NVMe aliases serve OpenCode sessions side by side. Their slots share one KV pool that grows with use, so no slot
// reserves a full context; a conversation that loses its place waits in this much RAM instead of being read again.
const SHARED = { 'max-running': 4, 'conversation-cache-mib': 4096 }
const SINGLE = { 'max-running': 1 }

export const RESERVE_MIB = 2048

export interface Pack { readonly alias: string; readonly file: string; readonly size: number }

export function packOf(alias: Alias): Pack {
  if (alias === MUSE_ALIAS) return { alias: MUSE_PACK_ALIAS, file: MUSE_PACK_FILE, size: MUSE_PACK_SIZE }
  if (alias === MUSE_UNCENSORED_ALIAS) {
    return { alias: MUSE_UNCENSORED_PACK_ALIAS, file: MUSE_UNCENSORED_PACK_FILE, size: MUSE_UNCENSORED_PACK_SIZE }
  }
  return isAktor(alias)
    ? { alias: AKTOR_PACK_ALIAS, file: AKTOR_PACK_FILE, size: AKTOR_PACK_SIZE }
    : { alias: PACK_ALIAS, file: PACK_FILE, size: PACK_SIZE }
}
export const IDLE_SECONDS = 900

export function cachedPack(path: string, roots: string): boolean {
  return roots.split(':').some(root => {
    if (!isAbsolute(root)) return false
    const suffix = relative(root, path)
    return suffix !== '' && suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix)
  })
}

export function parseAlias(value: string | undefined): Alias {
  const alias = ALIASES.find(candidate => candidate === value)
  if (alias !== undefined) return alias
  throw new Error('Expected a configured Basalt A3B alias')
}

export function engineConfig(root: string, alias: Alias, port: number): object {
  if (isAktor(alias)) return aktorConfig(root, alias, port)
  if (alias === MUSE_ALIAS || alias === MUSE_UNCENSORED_ALIAS) return museConfig(root, alias, port)
  return {
    version: 2,
    models: [{
      model: join(root, PACK_ALIAS, PACK_FILE), alias, gpu: '0',
      'max-context': 262144, ...(alias === PACK_ALIAS ? SINGLE : SHARED), kv: 'int8', vision: 'dynamic',
      'ple-io': alias === PACK_ALIAS ? 'ram' : 'direct',
      ...(alias === NVME_12G_ALIAS ? LOW_VRAM : {}),
    }],
    engine: { drafter: 'dflash2', 'resident-budget-gib': 2, 'vram-reserve-mib': RESERVE_MIB },
    // The outer proxy owns lazy loading and idle teardown.
    server: { host: '127.0.0.1', port, lazy: false, 'image-remote-only': true },
  }
}

// aktor-lab's tools/start.sh --tier 32gb-5090 serving recipe, with the long context.
// The pack's bundled dflash2-nvfp4 drafter is selected by the engine itself under --spec 8.
// The RAM alias stages the n-gram table in anonymous RAM and mlocks it instead of reading it from the SSD.
function aktorConfig(root: string, alias: AktorAlias, port: number): object {
  return {
    version: 2,
    models: [{
      model: join(root, AKTOR_PACK_ALIAS, AKTOR_PACK_FILE), alias, gpu: '0',
      'max-context': 262144, ...(alias === AKTOR_RAM_ALIAS ? SINGLE : SHARED), kv: 'int8', vision: 'dynamic',
      'ple-io': alias === AKTOR_RAM_ALIAS ? 'ram' : 'direct',
      'resident-experts': true, 'kv-resident': 0, 'expert-profile': join(root, AKTOR_PACK_ALIAS, AKTOR_PROFILE_FILE),
      spec: 8, exp: 'df2_max_t=8,df2_solo_policy=0',
      ...(alias === AKTOR_12G_ALIAS ? LOW_VRAM : {}),
    }],
    server: { host: '127.0.0.1', port, lazy: false, 'image-remote-only': true },
  }
}

// The pack's DFlash 2 drafter runs at the engine's default 16-token windows; the model's own VRAM reserve applies.
function museConfig(root: string, alias: MuseAlias, port: number): object {
  const pack = packOf(alias)
  return {
    version: 2,
    models: [{
      model: join(root, pack.alias, pack.file), alias, gpu: '0',
      'max-context': MUSE_CONTEXT, 'max-running': 4, kv: 'int8', vision: 'dynamic',
      // Only for requests that name no effort; the chat template would otherwise pick xhigh.
      'reasoning-effort': 'medium',
    }],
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

