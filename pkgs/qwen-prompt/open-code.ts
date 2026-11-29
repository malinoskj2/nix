import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspect } from 'node:util'

export interface ListedModel {
  title: string
  context: number
  output: number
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
      models: Record<string, { name: string; limit: { context: number; output: number } }>
    }
  }
}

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
    }])),
  }
}

export function additionalConfiguration(port: number, major: number, models: Record<string, ListedModel>) {
  if (major !== 2) throw new Error(`OpenCode major version ${String(major)} has not been validated by this runner`)
  return {
    $schema: 'https://opencode.ai/config.json',
    providers: { local: { ...localProvider(port, models, 'Local · '), name: 'Local' } },
  }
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
