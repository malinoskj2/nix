import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspect } from 'node:util'

export interface ListedModel {
  title: string
  context: number
  output: number
  strata?: boolean
}

function configObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an OpenCode configuration object')
  }
  return { ...value }
}

export function parseConfigContent(content: string | undefined): Record<string, unknown> {
  return content?.trim() ? configObject(JSON.parse(content)) : {}
}

export function withStartupModel(binary: string, env: NodeJS.ProcessEnv, model: string): Record<string, unknown> {
  const config = parseConfigContent(env['OPENCODE_CONFIG_CONTENT'])
  // An explicit model on the primary agent takes precedence over the root model.
  let primary: string | undefined
  try {
    const output = execFileSync(binary, ['debug', 'agents', '--standalone'], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 1024 * 1024,
    })
    const agents: unknown = JSON.parse(output)
    if (Array.isArray(agents)) {
      const agent = agents.map(configObject).find(row => row['mode'] !== 'subagent' && row['hidden'] !== true)
      if (typeof agent?.['id'] === 'string') primary = agent['id']
    }
  } catch {
    // A missing metadata probe still leaves OpenCode's root model override.
  }
  const agents = configObject(config['agents'] ?? {})
  return {
    ...config, model,
    ...(primary ? { agents: { ...agents, [primary]: { ...configObject(agents[primary] ?? {}), model } } } : {}),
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
  const major = /^(?:opencode\s+)?v?(\d+)\./u.exec(version.trim())?.[1]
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

export function localProvider(port: number, models: Record<string, ListedModel>, prefix = ''): OpenCodeConfiguration['providers']['local-qwen'] {
  return {
    package: '@opencode/ai/providers/openai-compatible',
    name: 'Local Qwen',
    env: ['QWEN_LOCAL_API_KEY'],
    settings: { baseURL: `http://127.0.0.1:${String(port)}/v1` },
    models: Object.fromEntries(Object.entries(models).map(([name, model]) => [name, {
      name: `${prefix}${model.title}`,
      limit: { context: model.context, output: model.output },
      settings: { reasoningEffort: REASONING_EFFORTS[0] },
      capabilities: { reasoning: { supported: true, effort: [...REASONING_EFFORTS].reverse() } },
    }])),
  }
}

export function additionalConfiguration(port: number, major: number, models: Record<string, ListedModel>) {
  if (major !== 2) throw new Error(`OpenCode major version ${String(major)} has not been validated by this runner`)
  const only = (strata: boolean) => Object.fromEntries(Object.entries(models).filter(([, model]) => Boolean(model.strata) === strata))
  const providers: Record<string, OpenCodeConfiguration['providers']['local-qwen']> = {
    local: { ...localProvider(port, only(false), 'Local · '), name: 'Local' },
  }
  const strata = only(true)
  if (Object.keys(strata).length) providers['local-strata'] = { ...localProvider(port, strata, 'Local · Strata · '), name: 'Local - Strata' }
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
