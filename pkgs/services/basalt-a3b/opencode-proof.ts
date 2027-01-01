import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Invalid OpenCode proof data')
  return { ...value }
}

export function proofConfig(provider: string, marker: string): string {
  if (!isAbsolute(marker) || ['*', '?', '[', ']', '{', '}'].some(character => marker.includes(character))) {
    throw new Error('The marker permission requires an absolute path without glob characters')
  }
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: marker, effect: 'allow' },
    { action: 'read', resource: basename(marker), effect: 'allow' },
  ]
  return JSON.stringify({
    ...object(JSON.parse(provider)), warming: false, update: 'disable', share: 'disabled',
    permissions, default_agent: 'a3b-marker-proof',
    agents: {
      'a3b-marker-proof': {
        mode: 'primary', permissions, steps: 3,
        system: 'Read the one absolute marker file named in the request with the read tool, then return its contents. Do not use any other tool or path.',
      },
    },
  })
}

function proofText(part: unknown): string {
  const text = object(part)['text']
  if (typeof text !== 'string') throw new TypeError('Invalid OpenCode proof text')
  return text
}

export function assertMarkerProof(output: string, markerPath: string, marker: string): void {
  let reads = 0
  let answer = ''
  for (const line of output.split('\n').filter(line => line.trim() !== '')) {
    const event = object(JSON.parse(line))
    if (event['type'] === 'error') throw new Error('OpenCode reported a proof error')
    if (event['type'] === 'text') {
      answer += proofText(event['part'])
    }
    if (event['type'] !== 'tool_use') continue
    const part = object(event['part'])
    const state = object(part['state'])
    const input = object(state['input'])
    if (part['tool'] !== 'read' || input['path'] !== markerPath) throw new Error('OpenCode requested an unexpected tool or read path')
    reads++
    if (reads !== 1 || state['status'] !== 'completed' || typeof state['output'] !== 'string' || !state['output'].includes(marker)) {
      throw new Error('The first exact marker read did not complete successfully')
    }
  }
  if (reads !== 1) throw new Error('OpenCode did not prove exactly one successful marker read')
  if (!answer.includes(marker)) throw new Error('OpenCode did not return the marker contents')
}

async function saveProof(artifact: string, stdout: string, stderr: string): Promise<void> {
  await writeFile(`${artifact}.jsonl`, stdout, { mode: 0o600 })
  await writeFile(`${artifact}.stderr.log`, stderr, { mode: 0o600 })
}

export async function markerProof(options: {
  readonly directory: string
  readonly provider: string
  readonly alias: string
  readonly markerPath: string
  readonly marker: string
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
  readonly artifact: string
}): Promise<void> {
  const { directory, markerPath, marker, env, signal, artifact } = options
  const state = join(directory, 'opencode-proof-state')
  await mkdir(state, { recursive: true, mode: 0o700 })
  const config = proofConfig(options.provider, markerPath)
  const configPath = join(state, 'config.json')
  await writeFile(configPath, config, { mode: 0o600 })
  const result = await execute('opencode', ['run', '--standalone', '--agent', 'a3b-marker-proof', '--model', `local-basalt/${options.alias}`, '--format', 'json',
    `Read the exact absolute file ${JSON.stringify(markerPath)} once with the read tool, then return its exact contents.`], {
    cwd: directory, signal, timeout: 600000, maxBuffer: 4 * 1024 * 1024,
    env: {
      PATH: env['PATH'], XDG_RUNTIME_DIR: env['XDG_RUNTIME_DIR'], HOME: directory,
      XDG_CONFIG_HOME: join(state, 'config'), XDG_DATA_HOME: join(state, 'data'),
      XDG_STATE_HOME: join(state, 'state'), XDG_CACHE_HOME: join(state, 'cache'),
      OPENCODE_CONFIG: configPath, OPENCODE_CONFIG_CONTENT: config,
      OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
      NO_PROXY: '127.0.0.1,localhost',
    },
  }).catch(async (error: unknown) => {
    if (error instanceof Error && 'stdout' in error && 'stderr' in error && typeof error.stdout === 'string' && typeof error.stderr === 'string') {
      await saveProof(artifact, error.stdout, error.stderr)
    }
    throw new Error('OpenCode marker proof subprocess failed', { cause: error })
  })
  await saveProof(artifact, result.stdout, result.stderr)
  assertMarkerProof(result.stdout, markerPath, marker)
}
