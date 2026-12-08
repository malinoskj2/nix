import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ALIASES, IDLE_SECONDS, PACK_ALIAS } from './profile.ts'

const execute = promisify(execFile)
const baseURL = 'http://127.0.0.1:8742'

async function request(path: string, body?: object): Promise<string> {
  const response = await fetch(`${baseURL}${path}`, {
    headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(600000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, text.slice(-2000))
  return text
}

async function status(): Promise<string> {
  return (await execute('gpu-status', ['--json'], { timeout: 15000, maxBuffer: 1024 * 1024 })).stdout
}

async function unloaded(directory: string, stage: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const state = await status()
    if (!state.includes('Basalt A3B')) {
      await writeFile(join(directory, `${stage}-gpu.json`), state)
      return
    }
    await delay(1000)
  }
  throw new Error('Basalt still owns a GPU lease after unload')
}

async function main(): Promise<void> {
  if (process.env['GPU_LEASE_ID']) throw new Error('Run the verification outside a reservation; each lazy request owns its lease')
  const output = process.argv[2]
  const provider = process.argv[3]
  if (!output || !provider) throw new Error('Usage: basalt-a3b-verify OUTPUT_DIRECTORY PROVIDER_JSON')
  const directory = resolve(output)
  await mkdir(directory, { recursive: true })
  await execute('local-models', ['preflight', PACK_ALIAS], { timeout: 30000 })
  await unloaded(directory, 'initial')
  await writeFile(join(directory, 'read-marker.txt'), 'BASALT_TOOL_READ_OK\n')
  const config = await readFile(provider, 'utf8')
  const stop = new AbortController()
  const sampling = (async () => {
    while (!stop.signal.aborted) {
      await appendFile(join(directory, 'gpu-samples.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), status: await status() })}\n`)
      await delay(1000, undefined, { signal: stop.signal }).catch((error: unknown) => { if (!stop.signal.aborted) throw error })
    }
  })()
  // Observe sampling errors immediately while still awaiting cleanup below.
  void sampling.catch(() => { stop.abort() })
  try {
    for (const [index, alias] of [ALIASES[0], ALIASES[1], ALIASES[0]].entries()) {
      const began = performance.now()
      const response = await request('/v1/chat/completions', {
        model: alias, messages: [{ role: 'user', content: 'Say BASALT_OK.' }], max_tokens: 256,
      })
      await writeFile(join(directory, `request-${String(index)}.json`), response)
      await appendFile(join(directory, 'requests.jsonl'), `${JSON.stringify({ alias, elapsedMs: performance.now() - began })}\n`)
      const harness = await execute('opencode', ['run', '--standalone', '--auto', '--model', `local-basalt/${alias}`, '--format', 'json',
        'Read read-marker.txt using a file tool, then return its exact contents.'], {
        cwd: directory, timeout: 600000, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, OPENCODE_CONFIG_CONTENT: config, OPENCODE_DISABLE_AUTOUPDATE: 'true' },
      })
      await writeFile(join(directory, `opencode-${String(index)}.jsonl`), harness.stdout)
      await writeFile(join(directory, `opencode-${String(index)}.stderr.log`), harness.stderr)
      assert.match(harness.stdout, /BASALT_TOOL_READ_OK/u)
      assert.match(harness.stdout, /"type"\s*:\s*"tool"/u)
    }
    await request('/api/models/unload', {})
    await unloaded(directory, 'manual-unload')
    await request('/v1/chat/completions', { model: ALIASES[1], messages: [{ role: 'user', content: 'Say RELOAD_OK.' }], max_tokens: 256 })
    process.stderr.write('basalt-a3b-verify: waiting for the real 900-second idle unload\n')
    await delay((IDLE_SECONDS + 10) * 1000)
    await unloaded(directory, 'idle-unload')
    await request('/v1/chat/completions', { model: ALIASES[0], messages: [{ role: 'user', content: 'Say RELOADED_AFTER_IDLE.' }], max_tokens: 256 })
    await request('/api/models/unload', {})
    await unloaded(directory, 'final')
    await writeFile(join(directory, 'PASS'), 'Both aliases, alternating modes, OpenCode file tools, manual unload/reload, and 900-second idle unload/reload passed.\n')
  } finally {
    try {
      await request('/api/models/unload', {})
      await unloaded(directory, 'cleanup')
    } finally {
      stop.abort()
      await sampling
    }
  }
}

try {
  await main()
} catch (error) {
  process.stderr.write(`basalt-a3b-verify: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
