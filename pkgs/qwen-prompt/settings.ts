import { homedir } from 'node:os'
import { join } from 'node:path'

export interface Settings {
  env: NodeJS.ProcessEnv
  stopSeconds: number
  unloadSeconds: number
  idleMinutes: string
  lease: string | undefined
  models: string
  cache: string
  state: string
}

export function settings(env: NodeJS.ProcessEnv): Settings {
  const stopSeconds = Number(env['QWEN_SERVER_STOP_SECONDS'] ?? '20')
  if (!Number.isFinite(stopSeconds)) throw new TypeError('Invalid QWEN_SERVER_STOP_SECONDS')
  return {
    env,
    stopSeconds,
    unloadSeconds: Math.ceil(stopSeconds) + 20,
    idleMinutes: env['QWEN_OPENCODE_IDLE_MINUTES'] ?? '5',
    lease: env['GPU_LEASE_ID'],
    models: env['MODEL_ROOT'] ?? join(homedir(), '.local/share/models'),
    cache: join(env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'qwen-prompt', 'strata'),
    state: join(env['XDG_STATE_HOME'] ?? join(homedir(), '.local/state'), 'qwen-prompt'),
  }
}

export function refuseNesting(config: Settings): void {
  if (config.lease) {
    throw new Error('Already inside a GPU reservation; invoke from outside it to avoid exceeding its budget')
  }
}
