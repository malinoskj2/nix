import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { supervise } from '../gpu-scheduler/supervise.ts'
import { linux } from '../gpu-scheduler/linux.ts'
import { gpuSnapshot } from '../gpu-scheduler/telemetry.ts'
import { ALIASES, BOOKING, cachedPack, engineConfig, leaseWatchdog, PACK_ALIAS, PACK_FILE, parseAlias, proxyConfig, stopReason } from './profile.ts'
import { serviceKey } from './key.ts'
import { createBridge } from './bridge.ts'

const execute = promisify(execFile)
const cli = fileURLToPath(import.meta.url)

function parsePort(value: string | undefined): number {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Invalid backend port')
  return number
}

async function load(alias: string | undefined, port: string | undefined): Promise<number> {
  const selected = parseAlias(alias)
  const number = parsePort(port)
  if (process.env['GPU_LEASE_ID']) throw new Error('The lazy listener must run outside a GPU lease')
  // Preflight is read-only; the host alone publishes and stages catalog weights.
  await execute('local-models', ['preflight', PACK_ALIAS], { timeout: 30000 })
  return linux.execPath(['gpu-run', '--vram', BOOKING, '--name', `Basalt A3B ${selected}`, '--model', PACK_ALIAS,
    '--kill-after', '5', '--', 'local-models', 'run', PACK_ALIAS, '--', process.execPath, cli, 'engine', selected, String(number)], [0, 1, 2])
}

async function engine(alias: string | undefined, port: string | undefined): Promise<number> {
  const selected = parseAlias(alias)
  const number = parsePort(port)
  const lease = process.env['GPU_LEASE_ID']
  const root = process.env['MODEL_LOAD_ROOT']
  if (!lease || !/^[0-9a-f]{32}$/u.test(lease) || !root) throw new Error('Basalt requires GPU and model leases')
  const path = await realpath(join(root, PACK_ALIAS, PACK_FILE))
  if (!cachedPack(path, process.env['BASALT_A3B_SSD_ROOTS'] ?? '')) throw new Error('Basalt requires a staged shared SSD copy; no media fallback is allowed')
  const pack = await stat(path)
  if (!pack.isFile() || pack.size !== 46795561695) throw new Error('Incomplete Basalt pack')
  const directory = process.env['GPU_SCHEDULER_DIR'] ?? `/run/user/${String(process.getuid?.())}/gpu-scheduler`
  const initial = stopReason(await gpuSnapshot(directory), lease, true)
  if (initial) throw new Error(initial)
  const temporary = await mkdtemp(join(tmpdir(), 'basalt-a3b-engine-'))
  try {
    const config = join(temporary, 'config.json')
    await writeFile(config, JSON.stringify(engineConfig(root, selected, number)), { mode: 0o600 })
    const watch = leaseWatchdog(lease, performance.now())
    const result = await supervise({
      command: ['basalt-server', '--config', config], fd: 2, lease, killAfter: 2,
      watch: async options => {
        try {
          return watch(await gpuSnapshot(directory, options), performance.now())
        } catch (error) {
          return `GPU watchdog unavailable: ${error instanceof Error ? error.message : String(error)}`
        }
      },
    })
    if (result.stopped) process.stderr.write(`basalt-a3b: stopped: ${result.stopped}\n`)
    return result.stopped ? 75 : result.code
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
  if (process.env['GPU_LEASE_ID']) throw new Error('The lazy listener must run outside a GPU lease')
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
