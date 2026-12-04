import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { hasCode } from './processes.ts'
import { settings } from './settings.ts'

const executable = process.env['QWEN_TEST_BIN']
export const modelFixtures = {
  dense: {
    regular: ['qwen4-35b-a3b', 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'],
    uncensored: ['qwen3.8-27b-uncensored', 'Qwen3.8-27B-Uncensored-Q5_K_M.gguf'],
  },
  moe: {
    regular: ['qwen3.8-flash-next', 'Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf'],
    uncensored: ['qwen3.8-flash-next-uncensored', 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_XXS-00001-of-00002.gguf'],
  },
  bonsai: ['ternary-bonsai-2.5-27b', 'Ternary-Bonsai-2.5-27B-Q2_0.gguf'],
} as const

export const dense = modelFixtures.dense.uncensored
export const moe = modelFixtures.moe.uncensored
export const qwen4Files = [
  modelFixtures.dense.regular[1], 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 'mmproj-BF16.gguf',
]
const forwarded = ['project-dir', '--prompt', '-h', '--uncensored', '--moe']
export const generatedPrompt = '  --literal $(touch SHOULD_NOT_EXIST) "\' \u0060echo test\u0060\nQuotes: "hello" λ\r\n\n'

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return false
    throw error
  }
}

export async function until(predicate: () => boolean, message: () => string = () => 'fixture did not settle'): Promise<void> {
  const deadline = performance.now() + 15000
  while (!predicate()) {
    assert(performance.now() < deadline, message())
    await delay(50)
  }
}

export function temp(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'qwen-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

interface Pipeline {
  child: ReturnType<typeof spawn>
  result: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>
  stderr: () => string
}

function pipeline(command: string, args: readonly string[], options: {
  env: NodeJS.ProcessEnv
  cwd: string
  stdin: 'ignore' | 'pipe'
}): Pipeline {
  const { env, cwd, stdin } = options
  const child = spawn(command, args, { env, cwd, stdio: [stdin, 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text })
  const result: Pipeline['result'] = new Promise((fulfill, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => fulfill({ code, signal, stdout, stderr }))
  })
  void result.catch(() => undefined)
  return { child, result, stderr: () => stderr }
}

interface Fixture {
  root: string
  path: (name: string) => string
  read: (name: string) => string
  maybeRead: (name: string) => string
  json: (name: string, value: unknown) => void
  tokens: (name: string) => string[]
  env: NodeJS.ProcessEnv
  pids: () => number[]
  events: () => string[]
  run: (name: string, args: readonly string[], overrides?: NodeJS.ProcessEnv, stdin?: 'ignore' | 'pipe') => Pipeline
  startInteractive: (scenario: string, flags?: string[], overrides?: NodeJS.ProcessEnv) => Pipeline
  waitReady: (process: Pipeline) => Promise<void>
  released: () => boolean
}

export function fixture(t: TestContext): Fixture {
  assert(executable, 'Set QWEN_TEST_BIN to the installed fixture launcher directory')
  const root = mkdtempSync(join(tmpdir(), 'qwen-test-'))
  const path = (name: string) => join(root, name)
  const read = (name: string) => readFileSync(path(name), 'utf8')
  const maybeRead = (name: string) => existsSync(path(name)) ? read(name) : ''
  const tokens = (name: string) => maybeRead(name).split(/\s+/u).filter(Boolean)
  const pids = () => tokens('servers').map(Number)
  const events = () => tokens('gpu.log').filter((_, index) => index % 2 === 0)
  const released = () => !pids().some(alive) && events().filter(event => event === 'acquire').length
    === events().filter(event => event === 'release').length
  const bin = path('bin')
  const env = { ...process.env }
  delete env['GPU_LEASE_ID']
  delete env['QWEN_SERVER_STOP_SECONDS']
  delete env['QWEN_OPENCODE_IDLE_MINUTES']
  Object.assign(env, {
    FIXTURE: root,
    PATH: `${bin}:${env['PATH'] ?? ''}`,
    MODEL_ROOT: root,
    TMPDIR: path('session temp'),
    XDG_CACHE_HOME: path('cache'),
    XDG_STATE_HOME: path('state'),
    XDG_CONFIG_HOME: path('config'),
    XDG_DATA_HOME: path('data'),
    EXPECT_VRAM: '27GiB',
    EXPECT_CONTEXT: '262144',
    EXPECT_MODEL: dense[1],
    EXPECT_DEFAULT: 'qwen',
  })

  mkdirSync(bin)
  mkdirSync(path('session temp'))
  for (const name of ['gpu-run', 'llama-server', 'opencode', 'strata-server', 'strata-pack', 'strata',
    'strata-dsv41', 'strata-dsv41-pack', 'strata-dsv41-server']) {
    writeFileSync(join(bin, name), `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fake-command.fixture.ts', import.meta.url).href)}\n`, { mode: 0o700 })
  }
  const models = [...Object.values(modelFixtures.dense), ...Object.values(modelFixtures.moe), modelFixtures.bonsai]
  for (const [alias, filename] of models) {
    mkdirSync(path(`by-name/${alias}`), { recursive: true })
    for (const file of alias === modelFixtures.dense.regular[0] ? qwen4Files : [filename]) {
      writeFileSync(path(`by-name/${alias}/${file}`), 'fake')
    }
  }
  const json = (name: string, value: unknown) => writeFileSync(path(name), JSON.stringify(value))
  json('catalog.json', { entries: Object.fromEntries(models.map(([alias, filename]) => [alias, {
    files: (alias === modelFixtures.dense.regular[0] ? qwen4Files : [filename])
      .map(target => ({ target, size: 4, sha256: 'a'.repeat(64) })),
  }])) })
  json('readiness.json', { entries: Object.fromEntries(models.map(([alias]) => [alias, { status: 'ready' }])) })
  writeFileSync(path('prompt.txt'), generatedPrompt)

  const children: ReturnType<typeof pipeline>[] = []
  t.after(async () => {
    try {
      for (const { child, result } of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM')
          const kill = setTimeout(() => child.kill('SIGKILL'), 5000).unref()
          try {
            await result
          } finally {
            clearTimeout(kill)
          }
        }
      }
      for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const run: Fixture['run'] = (name, args, overrides = {}, stdin = 'ignore') => {
    const child = pipeline(resolve(executable, name), args, { env: { ...env, ...overrides }, cwd: root, stdin })
    children.push(child)
    return child
  }
  const startInteractive = (scenario: string, flags = ['--uncensored'], overrides: NodeJS.ProcessEnv = {}) =>
    run('qwen-opencode', ['--idle-minutes', '0.02', ...flags, ...forwarded], { SCENARIO: scenario, ...overrides })
  const waitReady = (process: ReturnType<typeof pipeline>) => until(() => {
    assert.equal(process.child.exitCode, null, process.stderr())
    return existsSync(path('ready'))
  })

  return { root, path, read, maybeRead, json, tokens, env, pids, events, run, startInteractive, waitReady, released }
}

interface PackFixture extends Fixture {
  model: string
  catalog: (digest: string) => void
  config: ReturnType<typeof settings>
  pack: string
}

export function packFixture(t: TestContext): PackFixture {
  const f = fixture(t)
  const model = f.path('by-name/flash/model-00001-of-00002.gguf')
  mkdirSync(join(f.root, 'by-name', 'flash'))
  writeFileSync(model, '')
  const catalog = (digest: string) => f.json('catalog.json', { entries: { flash: { files: [
    { target: basename(model), size: 0, sha256: digest },
    { target: 'model-00002-of-00002.gguf', size: 0, sha256: 'b'.repeat(64) },
    { target: 'mtp/rt/experts.bin', size: 0, sha256: 'c'.repeat(64) },
  ] } } })
  catalog('a'.repeat(64))
  const config = settings(f.env)
  return { ...f, model, catalog, config, pack: join(config.cache, basename(model)) }
}
