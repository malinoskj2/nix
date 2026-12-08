import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { serviceKey } from './key.ts'
import { ALIASES, IDLE_SECONDS, PACK_ALIAS } from './profile.ts'
import { runVerification } from './verification.ts'

const execute = promisify(execFile)
const baseURL = 'http://127.0.0.1:8742'

async function request(path: string, key: string, signal: AbortSignal, body?: object): Promise<string> {
  signal.throwIfAborted()
  const response = await fetch(`${baseURL}${path}`, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]),
  })
  const text = await response.text()
  assert.equal(response.status, 200, text.slice(-2000))
  return text
}

async function status(signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const text = (await execute('gpu-status', ['--json'], { signal, timeout: 15000, maxBuffer: 1024 * 1024 })).stdout
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || !('telemetry_error' in value) || value.telemetry_error !== null ||
    !('memory' in value) || typeof value.memory !== 'object' || value.memory === null ||
    !('attribution_available' in value.memory) || value.memory.attribution_available !== true) {
    throw new Error('GPU status telemetry or attribution unavailable')
  }
  return text
}

async function unloaded(directory: string, stage: string, signal: AbortSignal): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const state = await status(signal)
    if (!state.includes('Basalt A3B')) {
      await writeFile(join(directory, `${stage}-gpu.json`), state)
      return
    }
    await delay(1000, undefined, { signal })
  }
  throw new Error('Basalt still owns a GPU lease after unload')
}

async function main(): Promise<void> {
  const output = process.argv[2]
  const provider = process.argv[3]
  if (!output || !provider) throw new Error('Usage: basalt-a3b-verify OUTPUT_DIRECTORY PROVIDER_JSON')
  const directory = resolve(output)
  await runVerification(directory, {
    preflight: async signal => {
      if (process.env['GPU_LEASE_ID']) throw new Error('Run the verification outside a reservation; each lazy request owns its lease')
      await execute('local-models', ['preflight', PACK_ALIAS], { signal, timeout: 30000 })
      await unloaded(directory, 'initial', signal)
      await writeFile(join(directory, 'read-marker.txt'), 'BASALT_TOOL_READ_OK\n')
      const key = await serviceKey(process.env['XDG_RUNTIME_DIR'])
      const config = await readFile(provider, 'utf8')
      return { key, config }
    },
    sample: status,
    exercise: async ({ key, config }, signal) => {
      for (const [index, alias] of [ALIASES[0], ALIASES[1], ALIASES[0]].entries()) {
        const began = performance.now()
        const response = await request('/v1/chat/completions', key, signal, {
          model: alias, messages: [{ role: 'user', content: 'Say BASALT_OK.' }], max_tokens: 256,
        })
        await writeFile(join(directory, `request-${String(index)}.json`), response)
        await appendFile(join(directory, 'requests.jsonl'), `${JSON.stringify({ alias, elapsedMs: performance.now() - began })}\n`)
        signal.throwIfAborted()
        const harness = await execute('opencode', ['run', '--standalone', '--auto', '--model', `local-basalt/${alias}`, '--format', 'json',
          'Read read-marker.txt using a file tool, then return its exact contents.'], {
          cwd: directory, signal, timeout: 600000, maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, OPENCODE_CONFIG_CONTENT: config, OPENCODE_DISABLE_AUTOUPDATE: 'true' },
        })
        await writeFile(join(directory, `opencode-${String(index)}.jsonl`), harness.stdout)
        await writeFile(join(directory, `opencode-${String(index)}.stderr.log`), harness.stderr)
        assert.match(harness.stdout, /BASALT_TOOL_READ_OK/u)
        assert.match(harness.stdout, /"type"\s*:\s*"tool"/u)
      }
      await request('/api/models/unload', key, signal, {})
      await unloaded(directory, 'manual-unload', signal)
      await request('/v1/chat/completions', key, signal, { model: ALIASES[1], messages: [{ role: 'user', content: 'Say RELOAD_OK.' }], max_tokens: 256 })
      process.stderr.write('basalt-a3b-verify: waiting for the real 900-second idle unload\n')
      await delay((IDLE_SECONDS + 10) * 1000, undefined, { signal })
      await unloaded(directory, 'idle-unload', signal)
      await request('/v1/chat/completions', key, signal, { model: ALIASES[0], messages: [{ role: 'user', content: 'Say RELOADED_AFTER_IDLE.' }], max_tokens: 256 })
    },
    cleanup: async ({ key }) => {
      const signal = AbortSignal.timeout(45000)
      await request('/api/models/unload', key, signal, {})
      await unloaded(directory, 'cleanup', signal)
    },
  })
}

try {
  await main()
} catch (error) {
  process.stderr.write(`basalt-a3b-verify: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
