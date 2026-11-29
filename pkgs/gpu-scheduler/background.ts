import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { access, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { delimiter, join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { Job } from './admission.ts'
import type { Reservation } from './arguments.ts'
import type { Scheduler } from './leases.ts'
import { childExit, forwardStops } from './supervise.ts'

const execute = promisify(execFile)

async function findCli(): Promise<string | undefined> {
  if (process.env['ORCA_CLI_COMMAND']) return process.env['ORCA_CLI_COMMAND']
  for (const name of ['orca', 'orca-ide']) {
    for (const directory of (process.env['PATH'] ?? '/bin:/usr/bin').split(delimiter)) {
      const path = join(directory, name)
      if (await access(path, 1).then(() => true, () => false)) return path
    }
  }
  return undefined
}

class OrcaWorker {
  private waiter: ChildProcess | undefined
  private readonly stop = new AbortController()
  private readonly cli: string
  readonly sender: string
  readonly dispatch: string

  private constructor(cli: string, sender: string, dispatch: string) {
    this.cli = cli
    this.sender = sender
    this.dispatch = dispatch
  }

  static async detect(dispatch?: string, sender?: string): Promise<OrcaWorker | null> {
    const session = process.env['ORCA_AGENT_SESSION_ID']
    const from = sender || (session ? `orca_session_id:${session}` : process.env['ORCA_TERMINAL_HANDLE'])
    if (!from) return null
    const cli = await findCli()
    if (!cli) return null
    if (dispatch) return new OrcaWorker(cli, from, dispatch)
    try {
      const { stdout } = await execute(cli, ['orchestration', 'check', '--peek', '--json', '--full'], { timeout: 30000 })
      const envelope: unknown = JSON.parse(stdout)
      if (typeof envelope !== 'object' || !envelope || !('result' in envelope)) return null
      const result = envelope.result
      if (typeof result !== 'object' || !result || !('dispatchId' in result)) return null
      const id = result.dispatchId
      return typeof id === 'string' && id ? new OrcaWorker(cli, from, id) : null
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return null
    }
  }

  async hold(): Promise<void> {
    const { signal } = this.stop
    while (!signal.aborted) {
      const started = performance.now()
      this.waiter = spawn(this.cli, [
        'orchestration', 'check', '--peek', '--wait', '--types', 'merge_ready', '--timeout-ms', '300000', '--json',
      ], { stdio: 'ignore' })
      await childExit(this.waiter).catch(() => undefined)
      if (!signal.aborted && performance.now() - started < 5000) {
        await delay(5000, undefined, { signal }).catch(() => undefined)
      }
    }
  }

  release(): void {
    this.stop.abort()
    this.waiter?.kill('SIGKILL')
  }

  async wake(subject: string, body: string): Promise<void> {
    const child = spawn(this.cli, [
      'orchestration', 'send', '--from', this.sender, '--to', `dispatch:${this.dispatch}`,
      '--type', 'status', '--subject', subject, '--body', body,
    ], { stdio: 'ignore', timeout: 60000 })
    try {
      await childExit(child)
    } catch (error) {
      process.stderr.write(`gpu-run: could not wake the Orca worker: ${String(error)}\n`)
    }
  }
}

async function logTail(path: string): Promise<string> {
  try {
    const handle = await open(path, 'r')
    try {
      const length = (await handle.stat()).size
      const buffer = Buffer.alloc(Math.min(length, 1500))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, length - buffer.length)
      return buffer.toString('utf8', 0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}

function optionsWithout(args: Reservation, excluded: readonly string[]): string[] {
  return args.optionTokens.filter(token => !excluded.includes(token.split('=', 1)[0] ?? ''))
}

export async function launchBackground(args: Reservation, cli: string): Promise<number> {
  const worker = await OrcaWorker.detect(args.orcaDispatch)
  if (!worker) {
    throw new Error('--background needs an Orca worker mailbox to wake; outside Orca, run gpu-run itself as a background command')
  }

  const log = resolve(args.log || join(tmpdir(), `gpu-run-${randomUUID().slice(0, 8)}.log`))
  const output = await open(log, 'a')
  const child = spawn(process.execPath, [
    ...process.execArgv, cli, args.action,
    ...optionsWithout(args, ['--background', '--orca-dispatch', '--log']),
    '--daemon-ready-fd=3', `--orca-dispatch=${worker.dispatch}`, `--orca-from=${worker.sender}`, `--log=${log}`,
    '--', ...args.command,
  ], { detached: true, stdio: ['ignore', output.fd, output.fd, 'pipe'] })
  const completion = childExit(child)
  completion.catch(() => undefined)
  child.unref()
  await output.close()
  let lease = ''
  const ready = child.stdio[3]
  if (ready && 'setEncoding' in ready) {
    ready.setEncoding('utf8')
    for await (const chunk of ready as AsyncIterable<string>) lease += chunk
  }
  if (!lease.trim()) {
    throw new Error(`background reservation failed to queue; see ${log}\n${await logTail(log)}`)
  }
  process.stdout.write(
    `gpu-run: queued ${args.label} as lease ${lease.slice(0, 8)} (cancel with: kill ${child.pid}); log ${log}\n` +
    `gpu-run: Orca will message dispatch ${worker.dispatch} when it finishes; you may end your turn\n`,
  )
  return 0
}

async function waitForLease(find: () => Promise<Job | undefined>, running: () => boolean): Promise<Job | undefined> {
  const deadline = performance.now() + 30000
  while (running() && performance.now() < deadline) {
    const job = await find()
    await delay(100)
    if (job) return job
  }
  return undefined
}

export async function runBackground(scheduler: Scheduler, args: Reservation, cli: string): Promise<number> {
  const worker = await OrcaWorker.detect(args.orcaDispatch, args.orcaFrom)
  const readyFd = args.daemonReadyFd
  if (!worker || readyFd === undefined) throw new Error('Orca worker mailbox unavailable')
  const started = performance.now()
  let outcome = 'stopped before finishing'
  const hold = worker.hold()
  const child = spawn(process.execPath, [
    ...process.execArgv, cli, args.action,
    ...optionsWithout(args, ['--wake-on-grant', '--daemon-ready-fd', '--orca-dispatch', '--orca-from', '--log']),
    '--', ...args.command,
  ], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  const restore = forwardStops(signal => { child.kill(signal) })
  let done = false
  const completion = childExit(child).finally(() => { done = true })
  completion.catch(() => undefined)
  const ownJob = async () => scheduler.locked(async () => (await scheduler.jobs()).find(job => job.pid === child.pid))
  let job
  try {
    job = await waitForLease(ownJob, () => !done)
    // Give Orca's filtered waiter time to register before releasing the launcher.
    await delay(1500)
    const ready = createWriteStream('', { fd: readyFd })
    ready.end(job?.id ?? '')
    await finished(ready)
    if (!job && !done) throw new Error('Background reservation failed to queue')

    let granted = false
    while (!done) {
      const current = await ownJob()
      if (!granted && current?.state === 'running') {
        granted = true
        process.stdout.write(`gpu-run: lease ${current.id.slice(0, 8)} granted\n`)
        if (args.wakeOnGrant) {
          await worker.wake(`gpu-run granted: ${args.label}`, `The reservation started and the command is running. Log: ${args.log}`)
        }
      }
      await delay(1000)
    }
    const code = await completion
    outcome = `exit ${code}`
    return code
  } catch (error) {
    if (child.connected) child.disconnect()
    await completion.catch(() => undefined)
    throw error
  } finally {
    restore()
    worker.release()
    await hold
    if (job && args.log) {
      const minutes = ((performance.now() - started) / 60000).toFixed(1)
      await worker.wake(
        `gpu-run finished: ${args.label} (${outcome})`,
        `${minutes} min including the queue. Log: ${args.log}\nLast output:\n${await logTail(args.log)}`,
      )
    }
  }
}
