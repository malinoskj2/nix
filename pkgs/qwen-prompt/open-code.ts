import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inspect, stripVTControlCharacters } from 'node:util'
import { guarded, start, stop } from './processes.ts'

export interface ListedModel {
  title: string
  context: number
  output: number
  provider?: 'strata' | 'deepseek'
}

function configObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an OpenCode configuration object')
  }
  return { ...value }
}

function parseConfigContent(content: string | undefined): Record<string, unknown> {
  return content?.trim() ? configObject(JSON.parse(content)) : {}
}

async function readOpenCodeRows(url: URL, auth: string, signal: AbortSignal): Promise<readonly unknown[]> {
  const cwd = process.cwd()
  url.searchParams.set('location[directory]', cwd)
  const response = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, redirect: 'error', signal })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    return []
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 1024 * 1024) throw new Error('OpenCode catalog metadata exceeds 1 MiB')
    chunks.push(chunk)
  }
  const { location, data } = configObject(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  return configObject(location)['directory'] === cwd && Array.isArray(data) ? data : []
}

async function readStartupSelection(address: string, auth: string, signal: AbortSignal, model: string): Promise<{
  agent: string
  available: boolean
} | undefined> {
  // A cold server can list `build` before the plugins apply the configured default.
  const plugins = await readOpenCodeRows(new URL('/api/plugin', address), auth, signal)
  if (!plugins.length) return undefined
  const agents = await readOpenCodeRows(new URL('/api/agent', address), auth, signal)
  if (!agents.length) return undefined
  // The API puts the effective default first. `debug agents` sorts its output by ID.
  const { id: agent, mode, hidden } = configObject(agents[0])
  if (typeof agent !== 'string' || mode === 'subagent' || hidden === true) return undefined
  const models = await readOpenCodeRows(new URL('/api/model', address), auth, signal)
  const available = models.some(row => {
    const { providerID, id } = configObject(row)
    return typeof providerID === 'string' && typeof id === 'string' && `${providerID}/${id}` === model
  })
  return { agent, available }
}

export async function verifyOpenCodeStartupModel(binary: string, env: NodeJS.ProcessEnv, model: string): Promise<string> {
  const password = randomBytes(24).toString('hex')
  const auth = Buffer.from(`opencode:${password}`).toString('base64')
  const config = parseConfigContent(env['OPENCODE_CONFIG_CONTENT'])
  const work = start(guarded([binary, 'serve', '--hostname', '127.0.0.1', '--port', '0'], { ownChild: true }), {
    env: {
      ...env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, warming: false }),
      OPENCODE_SERVER_USERNAME: 'opencode',
      OPENCODE_SERVER_PASSWORD: password,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let output = ''
  work.child.stdout?.on('data', (chunk: Buffer) => { output = `${output}${chunk.toString()}`.slice(-4096) })
  const signal = AbortSignal.timeout(5000)
  let catalogChecked = false
  try {
    while (!work.exited() && !signal.aborted) {
      const address = /^server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/mu.exec(output)?.[1]
      const selection = address ? await readStartupSelection(address, auth, signal, model) : undefined
      if (selection) {
        if (selection.available) return selection.agent
        catalogChecked = true
        break
      }
      await delay(100, undefined, { signal })
    }
  } catch {
    // A provider choice must not fall through to a different agent or model.
  } finally {
    await stop(work, 1, true)
  }
  const reason = catalogChecked ? 'is no longer available' : 'could not be verified'
  throw new Error(`Selected OpenCode model ${model} ${reason}. Reselect an available model in Orca.`)
}

export function withStartupModel(content: string | undefined, primary: string, model: string): Record<string, unknown> {
  const config = parseConfigContent(content)
  const agents = configObject(config['agents'] ?? {})
  return {
    ...config, model,
    agents: { ...agents, [primary]: { ...configObject(agents[primary] ?? {}), model } },
  }
}

export interface OpenCodeConfiguration {
  $schema: string
  model: string
  small_model: string
  enabled_providers: string[]
  update: 'disable'
  share: 'disabled'
  warming: boolean
  providers: {
    'local-qwen': {
      package: string
      name: string
      env: string[]
      settings: { baseURL: string }
      models: Record<string, {
        name: string
        limit: { context: number; output: number }
        settings: { reasoningEffort: string }
        capabilities: { reasoning: { supported: true; effort: string[] } }
      }>
    }
  }
}

export const REASONING_EFFORTS = ['xhigh', 'medium', 'low'] as const

export function opencodeMajor(version: string): number {
  const major = /^(?:opencode\s+)?v?(\d+)\./u.exec(stripVTControlCharacters(version).trim())?.[1]
  if (!major) throw new Error(`Unrecognized OpenCode version: ${inspect(version)}`)
  return Number(major)
}

export function checkedOpenCode(env: NodeJS.ProcessEnv, binary = 'opencode'): number {
  const major = opencodeMajor(execFileSync(binary, ['--version'], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }))
  configuration(1, major)
  return major
}

export function configuration(port: number, major: number,
  models: Record<string, ListedModel> = { qwen: { title: 'Local Qwen', context: 16384, output: 4096 } },
  selected = 'qwen'): OpenCodeConfiguration {
  if (major !== 2) throw new Error(`OpenCode major version ${String(major)} has not been validated by this runner`)
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `local-qwen/${selected}`,
    small_model: `local-qwen/${Object.hasOwn(models, 'qwen') ? 'qwen' : selected}`,
    enabled_providers: ['local-qwen'],
    update: 'disable',
    share: 'disabled',
    warming: false,
    providers: {
      'local-qwen': localProvider(port, models),
    },
  }
}

export function localProvider(port: number, models: Record<string, ListedModel>, prefix = '',
  efforts: readonly [string, ...string[]] = REASONING_EFFORTS): OpenCodeConfiguration['providers']['local-qwen'] {
  return {
    package: '@opencode/ai/providers/openai-compatible',
    name: 'Local Qwen',
    env: ['QWEN_LOCAL_API_KEY'],
    settings: { baseURL: `http://127.0.0.1:${String(port)}/v1` },
    models: Object.fromEntries(Object.entries(models).map(([name, model]) => [name, {
      name: `${prefix}${model.title}`,
      limit: { context: model.context, output: model.output },
      settings: { reasoningEffort: efforts[0] },
      capabilities: { reasoning: { supported: true, effort: [...efforts].reverse() } },
    }])),
  }
}

export function additionalConfiguration(port: number, major: number, models: Record<string, ListedModel>): {
  $schema: string
  providers: Record<string, OpenCodeConfiguration['providers']['local-qwen']>
} {
  if (major !== 2) throw new Error(`OpenCode major version ${String(major)} has not been validated by this runner`)
  const only = (provider?: ListedModel['provider']) => Object.fromEntries(Object.entries(models).filter(([, model]) => model.provider === provider))
  const providers: Record<string, OpenCodeConfiguration['providers']['local-qwen']> = {
    local: { ...localProvider(port, only(), 'Local · '), name: 'Local' },
  }
  const strata = only('strata')
  if (Object.keys(strata).length) providers['local-strata'] = { ...localProvider(port, strata, 'Local · Strata · '), name: 'Local - Strata' }
  const deepseek = only('deepseek')
  if (Object.keys(deepseek).length) {
    providers['local-deepseek'] = { ...localProvider(port, deepseek, 'Local · ', ['medium', 'low']), name: 'Local - DeepSeek' }
  }
  return { $schema: 'https://opencode.ai/config.json', providers }
}

export async function opencodeEnvironment(config: object,
  session: { directory: string; key: string; env: NodeJS.ProcessEnv }, options: { file: boolean } = { file: true }): Promise<NodeJS.ProcessEnv> {
  const path = join(session.directory, 'opencode.json')
  const content = JSON.stringify(config)
  if (options.file) await writeFile(path, content)
  return {
    ...session.env,
    OPENCODE_CONFIG_CONTENT: content,
    ...(options.file ? { OPENCODE_CONFIG: path } : {}),
    QWEN_LOCAL_API_KEY: session.key,
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
  }
}
