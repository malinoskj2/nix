import { randomBytes } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { boundedRead, commandLimits, execute } from './observe.ts'

function recipient(value: unknown): { target: string, on: string | null } {
  if (typeof value !== 'object' || value === null || !('ok' in value) || value.ok !== true ||
    !('result' in value) || typeof value.result !== 'object' || value.result === null ||
    !('bots' in value.result) || !Array.isArray(value.result.bots) ||
    !('unreachable' in value.result) || !Array.isArray(value.result.unreachable) || value.result.unreachable.length > 0) {
    throw new Error('Orca bot roster unavailable')
  }
  const bots = value.result.bots.filter((bot: unknown): bot is Record<string, unknown> & { id: string, name: string } =>
    typeof bot === 'object' && bot !== null && 'id' in bot && typeof bot.id === 'string' &&
    'name' in bot && typeof bot.name === 'string')
  const named = bots.filter(bot => bot.name.toLowerCase() === 'tohru')
  const targets = named.length > 0 ? named : bots.filter(bot => bot['role'] === 'manager')
  const bot = targets[0]
  if (targets.length !== 1 || !bot || bot['paused'] === true) {
    throw new Error('Tohru/manager absent, ambiguous or paused; notification pending')
  }
  const server = bot['server']
  const on = typeof server === 'object' && server !== null && 'on' in server ? server.on : null
  if (on !== null && on !== undefined && typeof on !== 'string') throw new Error('Invalid bot server selector')
  return { target: bot.id, on: on ?? null }
}

export async function notify(cli: string, body: string): Promise<void> {
  const { stdout } = await execute(cli, ['bot', 'list', '--json'], commandLimits)
  const roster: unknown = JSON.parse(stdout)
  const { target, on } = recipient(roster)
  // The systemd user service has no orchestration sender. Direct bot chat requires
  // an operation ID consisting of epoch milliseconds and 16 random bytes in hex.
  const request = `${Date.now()}-${randomBytes(16).toString('hex')}`
  const delivery = await execute(cli, [
    'bot', 'send', ...on !== null ? ['--environment', on] : [],
    '--bot', target, '--chat', 'new', '--text', body, '--request-id', request, '--json',
  ], commandLimits)
  const receipt: unknown = JSON.parse(delivery.stdout)
  if (typeof receipt !== 'object' || receipt === null || !('ok' in receipt) || receipt.ok !== true ||
    !('result' in receipt) || typeof receipt.result !== 'object' || receipt.result === null ||
    !('sessionId' in receipt.result) || typeof receipt.result.sessionId !== 'string' || !receipt.result.sessionId ||
    !('clientMessageId' in receipt.result) || typeof receipt.result.clientMessageId !== 'string' || !receipt.result.clientMessageId) {
    throw new Error('Notification delivery failed: missing Orca chat receipt')
  }
}

async function failureCooldown(path: string): Promise<number> {
  try {
    const value: unknown = JSON.parse(await boundedRead(path, 4096))
    if (typeof value === 'object' && value !== null && 'deliveredAt' in value &&
      typeof value.deliveredAt === 'number' && Number.isFinite(value.deliveredAt)) return value.deliveredAt
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      process.stderr.write(`gpu-watch: failure cooldown unreadable; attempting notification: ${String(error).slice(0, 500)}\n`)
    }
  }
  return 0
}

async function saveFailure(path: string, record: { at: number, delivery: string, deliveredAt?: number }): Promise<void> {
  try {
    await writeFile(`${path}.new`, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await rename(`${path}.new`, path)
  } catch (error) {
    process.stderr.write(`gpu-watch: could not record failure notification: ${String(error).slice(0, 500)}\n`)
  }
}

export async function reportFailure({ cli, directory, desktop }: {
  cli: string, directory: string, desktop: string
}): Promise<void> {
  const now = Date.now()
  const path = join(directory, 'failure-alert.json')
  const deliveredAt = await failureCooldown(path)
  if (now >= deliveredAt && now - deliveredAt < 6 * 60 * 60_000) return
  await mkdir(directory, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
    process.stderr.write(`gpu-watch: failure state directory unavailable: ${String(error).slice(0, 500)}\n`)
  })
  await saveFailure(path, { at: now, delivery: 'pending' })
  const body = 'The scheduled GPU watch failed or exceeded its 90-second deadline. Health is unknown; inspect journalctl --user -u gpu-watch.service and gpu-watch-failure.service. This does not authorize killing workloads or releasing GPU leases.'
  let delivery = 'orca'
  try {
    await notify(cli, body)
  } catch (error) {
    process.stderr.write(`gpu-watch: Orca failure reporting failed; attempting desktop notification: ${String(error).slice(0, 1000)}\n`)
    await execute(desktop, ['--urgency=critical', '--app-name=gpu-watch', 'GPU watch failed', body], commandLimits)
    delivery = 'desktop'
  }
  await saveFailure(path, { at: now, deliveredAt: now, delivery })
  process.stdout.write(`${JSON.stringify({ event: 'watch-failure', delivery, at: now })}\n`)
}

