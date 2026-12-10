import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { supervise } from '../gpu-scheduler/supervise.ts'
import { AKTOR_ALIAS, ALIASES, cachedPack, engineConfig, packOf, parseAlias, proxyConfig } from './profile.ts'
import { serviceKey } from './key.ts'
import { createBridge } from './bridge.ts'

const execute = promisify(execFile)
const cli = fileURLToPath(import.meta.url)

function parsePort(value: string | undefined): number {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Invalid backend port')
  return number
}

// OpenCode's local models bypass the GPU scheduler by the owner's decision: a load never
// waits for, books or is stopped by a reservation, and the engine runs with an empty
// GPU_LEASE_ID, so its VRAM counts as outside every lease.
async function load(alias: string | undefined, port: string | undefined): Promise<number> {
  const selected = parseAlias(alias)
  const number = parsePort(port)
  const pack = packOf(selected)
  // Preflight is read-only; the host alone publishes and stages catalog weights.
  await execute('local-models', ['preflight', pack.alias], { timeout: 30000 })
  await execute('local-models', ['stage', pack.alias], { timeout: 15000 }).catch((error: unknown) => {
    process.stderr.write(`basalt-a3b: could not ask for model staging: ${error instanceof Error ? error.message : String(error)}\n`)
  })
  const { code } = await supervise({
    command: ['local-models', 'run', pack.alias, '--', process.execPath, cli, 'engine', selected, String(number)],
    fd: 2, lease: '', killAfter: 5,
  })
  return code
}

async function engine(alias: string | undefined, port: string | undefined): Promise<number> {
  const selected = parseAlias(alias)
  const number = parsePort(port)
  const root = process.env['MODEL_LOAD_ROOT']
  if (!root) throw new Error('Basalt requires a model lease')
  const expected = packOf(selected)
  const path = await realpath(join(root, expected.alias, expected.file))
  if (!cachedPack(path, process.env['BASALT_A3B_SSD_ROOTS'] ?? '')) throw new Error('Basalt requires a staged shared SSD copy; no media fallback is allowed')
  const pack = await stat(path)
  if (!pack.isFile() || pack.size !== expected.size) throw new Error('Incomplete Basalt pack')
  const server = selected === AKTOR_ALIAS ? process.env['BASALT_A3B_AKTOR_SERVER'] : 'basalt-server'
  if (!server) throw new Error('The aktor Basalt engine is not configured')
  const temporary = await mkdtemp(join(tmpdir(), 'basalt-a3b-engine-'))
  try {
    const config = join(temporary, 'config.json')
    await writeFile(config, JSON.stringify(engineConfig(root, selected, number)), { mode: 0o600 })
    const { code } = await supervise({ command: [server, '--config', config], fd: 2, lease: '', killAfter: 2 })
    return code
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function bridge(): Promise<number> {
  if (process.env['LISTEN_FDS'] !== '1' || process.env['LISTEN_PID'] !== String(process.pid)) {
    throw new Error('The sandbox bridge runs only from its systemd socket')
  }
  const server = createBridge({ runtime: process.env['XDG_RUNTIME_DIR'] })
  server.listen({ fd: 3 })
  await once(server, 'listening')
  process.stderr.write('basalt-a3b: sandbox bridge ready\n')
  await Promise.race([once(process, 'SIGTERM'), once(server, 'close')])
  server.close()
  server.closeAllConnections()
  return 0
}

async function main(): Promise<number> {
  const [action = 'serve', alias, port] = process.argv.slice(2)
  if (action === 'load') return load(alias, port)
  if (action === 'engine') return engine(alias, port)
  if (action === 'bridge' && alias === undefined) return bridge()
  if (action !== 'serve' || alias !== undefined) throw new Error('Usage: basalt-a3b [serve]')
  const key = await serviceKey(process.env['XDG_RUNTIME_DIR'], true)
  const temporary = await mkdtemp(join(tmpdir(), 'basalt-a3b-proxy-'))
  try {
    const config = join(temporary, 'proxy.json')
    await writeFile(config, JSON.stringify(proxyConfig([process.execPath, cli], key)), { mode: 0o600 })
    process.stderr.write(`basalt-a3b: lazy loopback listener 127.0.0.1:8742; ${ALIASES.join(', ')}\n`)
    const result = await supervise({
      command: ['llama-swap', '-config', config, '-listen', '127.0.0.1:8742'], fd: 2, lease: '', killAfter: 5,
    })
    return result.code
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  process.stderr.write(`basalt-a3b: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
