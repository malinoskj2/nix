import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const model = 'deepseek-v4.1-flash-ud-iq1-s'
const lease = process.env.GPU_LEASE_ID
const budgets = { startup: 240000, request: 120000, shutdown: 12000, sample: 2000 }
const scratch = '/mnt/scratch/models/test-cache/item-180/ud-iq1-s-dfcee0ec8d6b874c6663eca0fc55d90ab32534c8'

function command(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 1500 })
  if (result.status !== 0) throw new Error(`${command}: ${result.error?.message ?? result.status ?? result.signal}`)
  return result.stdout.trim()
}

function scheduler() {
  const status = JSON.parse(command('gpu-status', ['--json']))
  const job = status.jobs.find(job => job.id === lease && job.state === 'running' && job.mode === 'exclusive')
  if (!job) throw new Error('Exclusive GPU lease is unavailable')
  return {
    budgetMiB: status.memory.total_mib - status.memory.headroom_mib,
    headroomMiB: status.memory.headroom_mib,
    deviceMiB: status.memory.used_mib,
    leaseMiB: status.memory.attribution_available ? job.allocated_mib : null,
  }
}

function freePort() {
  const server = createServer()
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

function logSize(path) {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0
}

function processGroup() {
  return command('ps', ['-e', '-o', 'pid=,pgid=,rss=,stat=,comm='])
    .split('\n').map(row => row.trim().split(/\s+/u))
    .filter(([pid, group, , state, name]) =>
      Number(group) === process.pid && Number(pid) !== process.pid && name !== 'ps' && !state?.startsWith('Z'))
}

function processMetrics(group, read, optional) {
  return group.map(([pid, , rss, state, name]) => {
    const io = optional(`/proc/${pid}/io`, () => Object.fromEntries(
      [...read(`/proc/${pid}/io`, 'utf8').matchAll(/^(rchar|read_bytes|syscr):\s+(\d+)$/gmu)]
        .map(([, key, value]) => [key, Number(value)])))
    const wait = optional(`/proc/${pid}/wchan`, () => read(`/proc/${pid}/wchan`, 'utf8').trim())
    return { pid: Number(pid), rssKiB: Number(rss), state, name, io, wait }
  })
}

export async function runSmoke({
  directory, startServer, readProc = readFileSync, gpu = scheduler, group = processGroup,
  disk,
  limits = budgets, boot = () => ({}), onShutdownEscalation = () => process.kill(-process.pid, 'SIGKILL'),
}) {
  const resultFile = join(directory, 'result.json')
  const timeline = join(directory, 'progress.ndjson')
  const engineLog = join(directory, 'engine.log')
  const serverLog = join(directory, 'server.log')
  const ready = join(directory, 'ready.json')
  assertFresh(directory, ready, resultFile, `${resultFile}.tmp`, timeline, serverLog, engineLog)
  const report = {
    storage: 'scratch NVMe | Unsloth UD-IQ1_S', lease: lease ?? null, stage: 'preflight',
    peakLeaseMiB: null, peakDeviceMiB: null, peakRssMiB: null, samples: 0, unavailable: {},
  }
  const began = performance.now()
  const controller = new AbortController()
  const elapsed = () => Math.round(performance.now() - began)
  const persist = () => {
    writeFileSync(`${resultFile}.tmp`, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
    renameSync(`${resultFile}.tmp`, resultFile)
  }
  const event = (kind, data = {}) => appendFileSync(timeline,
    `${JSON.stringify({ kind, elapsedMs: elapsed(), stage: report.stage, ...data })}\n`, { mode: 0o600 })
  const stage = value => { report.stage = value; event('stage'); persist() }
  const optional = (name, read) => {
    try { return read() } catch (error) {
      const key = `${name} (${error.code ?? 'unavailable'})`
      report.unavailable[key] = (report.unavailable[key] ?? 0) + 1
      return null
    }
  }
  const peak = (name, value) => {
    if (Number.isFinite(value)) report[name] = Math.max(report[name] ?? 0, value)
  }
  function sample() {
    const vram = optional('gpu-status', gpu)
    const processes = optional('process group', group)
    const observed = processes ? processMetrics(processes, readProc, optional) : null
    peak('peakLeaseMiB', vram?.leaseMiB)
    peak('peakDeviceMiB', vram?.deviceMiB)
    if (observed?.length) peak('peakRssMiB', Math.round(observed.reduce((sum, process) => sum + process.rssKiB, 0) / 1024))
    report.samples += 1
    event('sample', {
      vram, processes: observed,
      scratchIo: disk ? optional('scratch device I/O', disk) : null,
      engineLogBytes: optional('engine log', () => logSize(engineLog)),
      serverLogBytes: optional('server log', () => logSize(serverLog)),
    })
    persist()
    if (vram?.leaseMiB > report.budgetMiB) controller.abort(new Error('Attributed VRAM exceeded the exclusive lease budget'))
  }
  const stop = signal => controller.abort(new Error(signal))
  const stops = { SIGINT: () => stop('SIGINT'), SIGTERM: () => stop('SIGTERM'), SIGHUP: () => stop('SIGHUP') }
  for (const [signal, notify] of Object.entries(stops)) process.on(signal, notify)
  const within = ms => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)])
  let timer
  let server
  let exit = null
  let exited
  let forced = false

  try {
    persist()
    Object.assign(report, boot())
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    stage('startup')
    const log = openSync(serverLog, 'wx', 0o600)
    try { server = startServer({ port, ready, log, engineLog, reserveMiB: Math.max(4096, report.headroomMiB ?? 0) }) }
    finally { closeSync(log) }
    exited = new Promise(resolve => {
      server.once('error', error => { exit = String(error); resolve() })
      server.once('exit', (code, signal) => { exit = code ?? signal; resolve() })
    })
    timer = setInterval(() => {
      try { sample() } catch (error) { controller.abort(error) }
    }, limits.sample)
    const startup = within(limits.startup)
    while (!existsSync(ready)) {
      startup.throwIfAborted()
      if (exit !== null) throw new Error(`Server exited during startup: ${exit}`)
      await delay(Math.min(100, limits.sample), undefined, { signal: startup })
    }
    stage('model-list')
    const list = await fetch(`${url}/v1/models`, { signal: within(5000) })
    if (!list.ok || !(await list.json()).data.some(item => item.id === model)) throw new Error('Model is absent from /v1/models')
    report.startupMs = elapsed()
    stage('prompt')
    const requestStarted = elapsed()
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST', signal: within(limits.request), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, stream: true, temperature: 0, max_tokens: 8,
        messages: [{ role: 'user', content: 'Reply only with the result of 17 + 25.' }],
      }),
    })
    if (!response.ok || !response.body) throw new Error(`Chat HTTP ${response.status}`)
    let remainder = ''
    let done = false
    let content = ''
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const rows = (remainder + chunk).split('\n')
      remainder = rows.pop()
      for (const raw of rows) {
        const row = raw.trimEnd()
        if (row === 'data: [DONE]') done = true
        else if (row.startsWith('data: ')) {
          const delta = JSON.parse(row.slice(6)).choices?.[0]?.delta?.content
          if (!delta) continue
          content = (content + delta).slice(0, 160)
          report.content = content
          if (report.firstTokenMs === undefined) {
            report.firstTokenMs = elapsed() - requestStarted
            stage('decode')
          }
        }
      }
    }
    report.requestMs = elapsed() - requestStarted
    if (!done || content.trim().replace(/[.!]$/u, '') !== '42') throw new Error('Expected the answer 42 and a completed SSE stream')
    report.result = 'passed'
  } catch (error) {
    report.result = 'failed'
    report.failedStage = report.stage
    report.error = String(controller.signal.reason ?? error.cause ?? error)
  } finally {
    clearInterval(timer)
    try {
      if (server) {
        stage('shutdown')
        optional('final sample', sample)
      }
    } finally {
      if (server) {
        if (exit === null) server.kill('SIGTERM')
        await Promise.race([exited, delay(limits.shutdown, undefined, { ref: false })])
        const remaining = optional('shutdown process group', group)
        forced = exit === null || remaining === null || remaining.length > 0
      }
      for (const [signal, notify] of Object.entries(stops)) process.off(signal, notify)
      report.serverExit = exit
      report.forcedGroupCleanup = forced
      if (forced) report.result = 'failed'
      report.elapsedMs = elapsed()
      report.stage = 'finished'
      try { event('stage'); persist() }
      finally { if (forced) onShutdownEscalation() }
    }
  }
  return report
}

function assertFresh(directory, ...paths) {
  if (paths.some(existsSync)) throw new Error(`Expected a fresh output directory: ${directory}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runtime, pack, directory] = process.argv.slice(2)
  if (!lease || !runtime || !pack || !directory || Number(command('ps', ['-o', 'pgid=', '-p', String(process.pid)])) !== process.pid) {
    throw new Error('Run under gpu-run in its own process group with: run-iq1s.mjs RUNTIME PACK RUN_DIRECTORY')
  }
  const config = join(directory, 'run.json')
  let blockDevice
  const report = await runSmoke({
    directory,
    disk() {
      const columns = readFileSync(`/sys/dev/block/${blockDevice}/stat`, 'utf8').trim().split(/\s+/u).map(Number)
      const [reads, , sectorsRead, readMs, , , , , inFlight] = columns
      return { reads, sectorsRead, readMs, inFlight }
    },
    boot() {
      if (command(join(runtime, 'bin', 'strata-dsv41'), ['--version']) !== 'strata-dsv41 0.1.59 build d2f096475') {
        throw new Error('Expected the pinned Strata v0.2.13 DeepSeek engine')
      }
      const geometry = readFileSync(join(pack, 'ds4.txt'), 'utf8')
      if (geometry.split('\n').find(line => line.startsWith('model_dir ')) !== `model_dir ${scratch}`
        || realpathSync(scratch) !== scratch) throw new Error('Pack must point at the local scratch smoke copy')
      const catalog = JSON.parse(readFileSync(new URL('../../local-models/catalog.json', import.meta.url), 'utf8'))
      const device = statSync(scratch).dev
      for (const file of catalog.entries['deepseek-v4.1-flash-gguf-iq1s'].files) {
        const local = lstatSync(join(scratch, file.target))
        if (!local.isFile() || local.size !== file.size || local.dev !== device) throw new Error(`Invalid scratch shard: ${file.target}`)
      }
      const [type, partition] = command('findmnt', ['--noheadings', '--raw', '--target', scratch, '--output', 'FSTYPE,MAJ:MIN']).split(/\s+/u)
      if (type !== 'ext4' || !/^\d+:\d+$/u.test(partition ?? '')) throw new Error('Expected the local ext4 scratch device')
      blockDevice = partition
      const gpu = scheduler()
      if (!Number.isFinite(gpu.leaseMiB)) throw new Error('GPU lease attribution is unavailable at startup')
      const available = Number(/^MemAvailable:\s+(\d+)/mu.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1])
      if (!(available >= 24 * 1024 ** 2)) throw new Error('Need 24 GiB available RAM before startup')
      return { ...gpu, initialAvailableRamMiB: Math.round(available / 1024) }
    },
    startServer({ port, ready, log, engineLog, reserveMiB }) {
      writeFileSync(config, JSON.stringify({
        exe: join(runtime, 'bin', 'strata-dsv41'),
        args: ['--pack', pack, '--gpus', '0', '--max-context', '8192', '--reserve-mib', String(reserveMiB),
          '--ssd-cache', '16', '--dspark', 'off', '--vision', 'off', '--expert-profile', 'none', '--parallel', '1'],
        tokenizer: join(pack, 'tokenizer'), arch: 'deepseek41', model_name: model, reasoning_effort: 'none', log: engineLog,
      }), { flag: 'wx', mode: 0o600 })
      const env = { ...process.env, DS4_WARM_GB: '0', DS4_IO_STATS: '1' }
      delete env.STRATA_API_KEY
      return spawn(join(runtime, 'bin', 'strata-dsv41-server'), [
        '--engine', 'strata', '--config', config, '--offline', '--host', '127.0.0.1', '--port', String(port),
        '--ready-file', ready, '--api-key', 'none', '--shutdown-timeout', '4',
      ], { stdio: ['ignore', log, log], env })
    },
  })
  console.log(JSON.stringify(report))
  process.exitCode = report.result === 'passed' ? 0 : 1
}
