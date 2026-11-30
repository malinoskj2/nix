import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { guarded, start, stop } from './processes.ts'
import type { Command, Workload } from './processes.ts'
import type { Settings } from './settings.ts'

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(error => {
        if (error) reject(error)
        else if (address && typeof address === 'object') resolve(address.port)
        else reject(new Error('Could not reserve a loopback port'))
      })
    })
  })
}

function shellQuote(argument: string): string {
  return /^[\w@%+=:,./-]+$/u.test(argument) ? argument : `'${argument.replaceAll("'", "'\"'\"'")}'`
}

interface SwapModel {
  name: string
  cmd: string
  proxy: string
  checkEndpoint: '/health'
  ttl: number
  unloadTimeout: number
}

export function swapModel(command: Command, options: { port: number; title: string; unloadSeconds: number; ttl?: number }): SwapModel {
  return {
    name: options.title,
    cmd: command.map(shellQuote).join(' '),
    proxy: `http://127.0.0.1:${String(options.port)}`,
    checkEndpoint: '/health',
    ttl: options.ttl ?? 0,
    unloadTimeout: options.unloadSeconds,
  }
}

export interface Selector {
  strategy: 'warm'
  targets: string[]
  name: string
}

interface SwapConfig {
  apiKeys: readonly [string]
  healthCheckTimeout: number
  sendLoadingState: boolean
  logToStdout: string
  models: Record<string, SwapModel>
  selectors?: Record<string, Selector>
}

export function swapConfig(models: SwapConfig['models'], options: {
  key: string; loadTimeout: number; loadingState: boolean; selectors?: Record<string, Selector> | undefined
}): SwapConfig {
  return {
    apiKeys: [options.key],
    healthCheckTimeout: Math.max(15, Math.trunc(options.loadTimeout)),
    sendLoadingState: options.loadingState,
    logToStdout: 'proxy,upstream,http',
    models,
    ...(options.selectors ? { selectors: options.selectors } : {}),
  }
}

interface Swap {
  work: Workload
  port: number
  key: string
}

function swapRequest(port: number, path: string, options: RequestInit): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(port)}${path}`, options)
}

function auth(key: string) {
  return { Authorization: `Bearer ${key}` }
}

export async function loadModel(swap: Swap, timeout: number, signal: AbortSignal): Promise<void> {
  const response = await swapRequest(swap.port, '/upstream/qwen/health', {
    headers: auth(swap.key),
    signal: AbortSignal.any([signal, AbortSignal.timeout((timeout + 15) * 1000)]),
  })
  const body = await response.text()
  if (!response.ok) throw new Error(`Loading Qwen failed with HTTP ${String(response.status)}: ${body.trim()}`)
}

async function ready(port: number, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await swapRequest(port, '/health', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    })
    await response.body?.cancel()
    return response.status === 200
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException || signal.aborted) return false
    throw error
  }
}

export async function startSwap(config: SwapConfig, options: {
  directory: string; port: number; signal: AbortSignal; settings: Settings; follow?: (stream: Readable) => void
}): Promise<Swap> {
  const { directory, port, signal, follow } = options
  const path = join(directory, 'llama-swap.json')
  await writeFile(path, JSON.stringify(config), { flag: 'wx', mode: 0o600 })
  signal.throwIfAborted()
  const command = guarded(['llama-swap', '-config', path, '-listen', `127.0.0.1:${String(port)}`],
    { ownChild: true, mergeOutput: follow !== undefined })
  const work = start(command, {
    detached: true, env: options.settings.env, stdio: ['ignore', follow ? 'pipe' : 2, follow ? 'ignore' : 2],
  })
  try {
    if (work.child.stdout) follow?.(work.child.stdout)
    const deadline = performance.now() + 30000
    while (!await ready(port, signal)) {
      signal.throwIfAborted()
      if (work.exited()) throw new Error(`llama-swap exited with code ${String(await work.result)}`)
      if (performance.now() >= deadline) throw new Error('Timed out starting llama-swap')
      await delay(100, undefined, { signal })
    }
    return { work, port, key: config.apiKeys[0] }
  } catch (error) {
    await stop(work, 10, true)
    signal.throwIfAborted()
    throw error
  }
}

export async function stopSwap(swap: Swap | undefined, grace: number): Promise<void> {
  if (!swap) return
  if (!swap.work.exited()) {
    try {
      const response = await swapRequest(swap.port, '/api/models/unload', {
        method: 'POST', headers: auth(swap.key), signal: AbortSignal.timeout(grace * 1000),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    } catch (error) {
      process.stderr.write(`Unloading llama-swap's models failed: ${String(error)}\n`)
    }
  }
  await stop(swap.work, grace, true)
}
