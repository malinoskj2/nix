import assert from 'node:assert/strict'
import type { StdioOptions } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { constants, existsSync, readFileSync } from 'node:fs'
import { access, mkdir, open, readdir, readlink, stat, unlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { linux } from './linux.ts'
import { bin, fixture, fs, idle, launch, limited, retainListener, shell } from './scheduler.fixture.ts'

async function until(predicate: () => boolean | Promise<boolean>, milliseconds = 5000): Promise<void> {
  const deadline = performance.now() + milliseconds
  while (!(await predicate())) {
    assert.ok(performance.now() < deadline, 'Timed out waiting for fixture')
    await delay(20)
  }
}

const goodTelemetry = '{"total_mib":32768,"used_mib":1000,"allocations_mib":{}}'
type Fixture = Awaited<ReturnType<typeof fixture>>

async function privateSocket(t: TestContext, f: Fixture, handler: (socket: Socket) => void): Promise<string> {
  await mkdir(f.directory, { recursive: true })
  const path = join(f.directory, 'telemetry.sock')
  const clients = new Set<Socket>()
  const server = createServer(socket => {
    clients.add(socket)
    socket.once('error', () => { socket.destroy() })
    socket.once('close', () => { clients.delete(socket) })
    handler(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  t.after(async () => {
    for (const socket of clients) socket.destroy()
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  })
  return path
}

for (const late of [goodTelemetry, '{"error":"attribution lost"}']) {
  test(`successful decode ignores a late ${late === goodTelemetry ? 'valid' : 'failed'} observation`, async t => {
    const f = await fixture(t)
    let requests = 0
    let watch: Socket | undefined
    await privateSocket(t, f, socket => {
      if (++requests === 2) watch = socket
      else socket.end(goodTelemetry)
    })
    const code = `${fs} const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(f.release)})) { clearInterval(timer); fs.writeSync(1, 'done'); }
    }, 20); setTimeout(() => process.exit(99), 10000).unref();`
    const decoder = await f.decoder('successful', [], code, false)
    await until(() => watch !== undefined)
    f.put('release', '')
    const reply = setTimeout(() => { watch?.end(late) }, 1500)
    try {
      const result = await limited(decoder.done, 1200)
      assert.equal(result.code, 0, result.err)
      assert.equal(result.out, 'done')
      assert.equal(requests, 2)
      assert.deepEqual(await f.jobs(), [])
    } finally {
      clearTimeout(reply)
      watch?.destroy()
    }
  })
}

test('an attributed detached decoder remains monitored after its launcher exits', async t => {
  const f = await fixture(t)
  let samples = 0
  await privateSocket(t, f, socket => {
    samples++
    const marker = f.marker('lease-id')
    if (!existsSync(marker)) { socket.end(goodTelemetry); return }
    const lease = f.read('lease-id')
    socket.end(JSON.stringify({ total_mib: 32768, used_mib: 6000, allocations_mib: { [lease]: 2000 } }))
  })
  const detached = `${fs}
    fs.writeFileSync(${JSON.stringify(f.marker('detached'))}, String(process.pid));
    fs.writeFileSync(${JSON.stringify(f.marker('lease-id'))}, process.env["GPU_LEASE_ID"]);
    ${idle}`
  const launcher = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(detached)}],
    { detached: true, stdio: 'ignore' }).unref();`
  const decoder = await f.decoder('detached', [], launcher, false)
  await until(() => existsSync(f.marker('detached')))
  const result = await limited(decoder.done, 17500)
  assert.equal(result.code, 75, result.err)
  assert.match(result.err, /over the 1536 MiB decode budget/)
  assert.ok(samples >= 2)
  assert.throws(() => process.kill(Number(f.read('detached')), 0), { code: 'ESRCH' })
})

test('invalid numeric options fail before publishing state or probing', async t => {
  const f = await fixture(t)
  const cases = [
    '--timeout=nan', '--timeout=inf', '--timeout=-inf', '--timeout=-1', '--timeout=-1e-324', '--timeout=1e308',
    '--kill-after=nan', '--kill-after=Infinity', '--kill-after=-Infinity', '--kill-after=-0.1',
    '--vram=9007199254740992MiB', '--vram=9007199254740991.1MiB', '--vram=8796093022208GiB', '--vram=0MiB',
  ]
  for (const option of cases) {
    const flags = option.startsWith('--vram') ? [option] : ['--exclusive', option]
    const result = await limited(f.start('invalid', flags).done)
    assert.equal(result.code, 2, `${option}: ${result.err}`)
  }
  await assert.rejects(access(f.directory), { code: 'ENOENT' })
  await assert.rejects(access(f.marker('probes')), { code: 'ENOENT' })
})

test('safe oversized VRAM uses the capacity diagnostic and signed zero permits a first attempt', async t => {
  const f = await fixture(t)
  const oversized = await limited(f.start('oversized', ['--vram=9007199254740991MiB']).done)
  assert.equal(oversized.code, 1)
  assert.match(oversized.err, /exceeds usable VRAM/i)
  for (const zero of ['-0', '+0', '0']) {
    const result = await limited(f.start('zero', ['--exclusive', `--timeout=${zero}`, `--kill-after=${zero}`], 'process.exitCode = 7').done)
    assert.equal(result.code, 7, result.err)
  }
})

test('the deadline covers admission-lock contention and telemetry', async t => {
  const f = await fixture(t)
  let requests = 0
  let held: Socket | undefined
  await privateSocket(t, f, socket => {
    requests++
    if (requests === 1) socket.end(goodTelemetry)
    else if (requests === 2) held = socket
    else socket.end(goodTelemetry)
  })
  const lock = await open(join(f.directory, 'admission.lock'), 'a+')
  try {
    assert.ok(linux.lockFile(lock.fd, true))
    const immediate = f.start('zero contention', ['--exclusive', '--timeout=0'], 'process.exitCode = 7')
    assert.equal((await limited(immediate.done, 1200)).code, 1)
    const queued = f.start('blocked on lock', ['--exclusive', '--timeout=.10'], 'process.exitCode = 7')
    await delay(350)
    assert.equal(requests, 0)
    linux.lockFile(lock.fd, false)
    assert.equal((await limited(queued.done)).code, 1)
  } finally {
    await lock.close()
  }
  const admitted = await limited(f.start('control', ['--exclusive'], 'process.exitCode = 7').done)
  assert.equal(admitted.code, 7, admitted.err)
  const blocked = f.start('blocked on telemetry', ['--exclusive', '--timeout=.2'], 'process.exitCode = 7')
  await until(() => held !== undefined)
  const release = setTimeout(() => { held?.end(goodTelemetry) }, 500)
  try {
    assert.equal((await limited(blocked.done)).code, 1)
    assert.deepEqual(await f.jobs(), [])
  } finally {
    clearTimeout(release)
    held?.destroy()
  }
})

test('trickling socket output cannot keep the admission lock indefinitely', async t => {
  const f = await fixture(t)
  let chunks = 0
  await privateSocket(t, f, socket => {
    const timer = setInterval(() => { socket.write(' '); chunks++ }, 100)
    socket.once('close', () => { clearInterval(timer) })
  })
  const status = await limited(f.startCli('status', ['--json']).done, 9500)
  assert.equal(status.code, 0, status.err)
  assert.match(status.out, /"attribution_available": false/)
  assert.ok(chunks >= 10)
  assert.equal(f.read('probes').trim().split('\n').length, 1)
  const lock = await open(join(f.directory, 'admission.lock'), 'a+')
  try { assert.ok(linux.lockFile(lock.fd, true)) } finally { await lock.close() }
})

test('nested decode searches PATH and rejects executable text without a shebang', async t => {
  const f = await fixture(t)
  await mkdir(f.marker('next'))
  await writeFile(f.marker('plain'), 'exit 0\n', { mode: 0o700 })
  await writeFile(f.marker('success'), 'exit 0\n', { mode: 0o600 })
  await writeFile(f.marker('next/success'), `#!${shell}\nexit 7\n`, { mode: 0o700 })
  const env = { GPU_LEASE_ID: '0'.repeat(32), PATH: `${f.root}:${f.marker('next')}:${process.env["PATH"]}` }
  const results = await Promise.all(['plain', 'missing-fixture-command', 'success'].map(name =>
    limited(f.startCli('decode', ['--', name], env).done)))
  assert.deepEqual(results.map(result => result.code), [1, 1, 7])
  assert.match(results[0]?.err ?? '', /exec format/i)
  assert.match(results[1]?.err ?? '', /no such file/i)
})

test('foreground and nested decode preserve all forwarded signals', async t => {
  const f = await fixture(t)
  for (const [signal, exit] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    const foreground = f.start('signal', ['--exclusive'], f.pidCode(`fore-${signal}`))
    const nested = f.startCli('decode', ['--', process.execPath, '-e', f.pidCode(`nest-${signal}`)], { GPU_LEASE_ID: '0'.repeat(32) })
    await until(() => existsSync(f.marker(`fore-${signal}`)) && existsSync(f.marker(`nest-${signal}`)))
    assert.equal(Number(f.read(`nest-${signal}`)), nested.child.pid)
    foreground.child.kill(signal)
    nested.child.kill(signal)
    assert.equal((await limited(foreground.done)).code, exit)
    assert.equal((await limited(nested.done)).signal, signal)
  }
})

test('escalation reaps a child forked after the first scan and releases the next job', async t => {
  const f = await fixture(t)
  const gate = f.marker('fork-now')
  const detached = `${fs}
    process.on('SIGTERM', () => {});
    fs.writeFileSync(${JSON.stringify(f.marker('late-pid'))}, String(process.pid));
    ${idle}`
  const workload = `${fs}
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    fs.writeFileSync(${JSON.stringify(f.marker('stubborn-pid'))}, String(process.pid));
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' }).unref();
      spawn(process.execPath, ['-e', ${JSON.stringify(detached)}], { detached: true, stdio: 'ignore' }).unref();
    }, 10);
    ${idle}`
  const preload = f.marker('fork-gate.cjs')
  await writeFile(preload, `${fs}
    const original = fs.readFileSync;
    let gate = false;
    process.once('SIGTERM', () => { gate = true; });
    fs.readFileSync = function(path, ...args) {
      const data = original.call(this, path, ...args);
      if (gate && typeof path === 'string' && path.startsWith('/proc/' + process.pid + '/task/') && path.endsWith('/children')) {
        gate = false;
        fs.writeFileSync(${JSON.stringify(gate)}, '');
        const deadline = Date.now() + 3500;
        const sleep = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(${JSON.stringify(f.marker('late-pid'))}) && Date.now() < deadline) Atomics.wait(sleep, 0, 0, 10);
      }
      return data;
    };
    require('node:module').syncBuiltinESMExports();
  `)
  const first = f.startCli('run', ['--exclusive', '--name', 'first', '--kill-after=0', '--', process.execPath, '-e', workload],
    { NODE_OPTIONS: `--require=${preload}` })
  await until(() => existsSync(f.marker('stubborn-pid')))
  const next = f.start('successor', ['--exclusive'], f.pidCode('successor'))
  await f.wait(jobs => jobs.some(job => job.label === 'successor' && job.state === 'waiting'))
  first.child.kill()
  assert.equal((await limited(first.done)).code, 137)
  await until(() => existsSync(f.marker('successor')))
  for (const pidFile of ['stubborn-pid', 'late-pid']) {
    assert.throws(() => process.kill(Number(f.read(pidFile)), 0), { code: 'ESRCH' })
  }
  assert.deepEqual((await f.jobs()).map(job => job.label), ['successor'])
  next.child.kill()
  await limited(next.done)
  assert.deepEqual(await f.jobs(), [])
})

test('the telemetry service skips abandoned peers and limits queued work', async t => {
  const f = await fixture(t)
  await writeFile(f.marker('nvidia-smi'), `#!${process.execPath}\n${fs}
    const marker = ${JSON.stringify(f.marker('probes'))};
    const args = process.argv.join(' ');
    const first = !fs.existsSync(marker);
    fs.appendFileSync(marker, args + '\\n');
    if (first) {
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(f.release)})) clearInterval(timer);
      }, 10);
    } else if (args.includes('query-gpu=uuid')) process.stdout.write('GPU-test, 32768, 1000');
  `, { mode: 0o700 })
  await f.serve()
  const path = join(f.directory, 'telemetry.sock')
  const first = createConnection(path)
  first.on('error', () => { first.destroy() })
  t.after(() => { first.destroy() })
  await until(() => existsSync(f.marker('probes')))
  const burst = Array.from({ length: 12 }, () => createConnection(path))
  const closed = burst.map(socket => new Promise<void>(resolve => {
    socket.once('error', () => { socket.destroy() })
    socket.once('connect', () => { socket.destroy() })
    socket.once('close', () => { resolve() })
  }))
  await limited(Promise.all(closed), 3000)
  assert.equal(f.read('probes').trim().split('\n').length, 1)
  const fresh = f.startCli('status', ['--json'])
  f.put('release', '')
  const result = await limited(fresh.done)
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /"attribution_available": true/)
  assert.equal(f.read('probes').trim().split('\n').length, 4)
})

test('adjacent nanosecond timestamps survive status and preserve FIFO', async t => {
  const f = await fixture(t)
  await mkdir(f.directory)
  const earlier = 1780000000000000001n
  const records = []
  try {
    for (const [label, id, timestamp] of [
      ['earlier', 'f'.repeat(32), earlier], ['later', '0'.repeat(32), earlier + 1n],
    ] as const) {
      const record = await open(join(f.directory, `${id}.json`), 'wx+')
      records.push(record)
      assert.ok(linux.lockFile(record.fd, true))
      const job = JSON.stringify({ label, id, origin: 'host', pid: process.pid, mode: 'exclusive', vram_mib: null, game: false, state: 'waiting' })
      await record.writeFile(`${job.slice(0, -1)},"created_ns":${timestamp}}`)
    }
    const result = await limited(f.startCli('status', ['--json']).done)
    assert.equal(result.code, 0, result.err)
    assert.match(result.out, /"created_ns": 1780000000000000001\b/)
    assert.match(result.out, /"created_ns": 1780000000000000002\b/)
    const jobs = await f.jobs()
    assert.equal(jobs.find(job => job.label === 'earlier')?.reason, null)
    assert.equal(jobs.find(job => job.label === 'later')?.reason, 'behind earlier in the queue')
  } finally {
    for (const record of records) await record.close()
  }
})

async function hasOpenFile(pid: number, path: string): Promise<boolean> {
  const directory = `/proc/${pid}/fd`
  for (const fd of await readdir(directory)) {
    if (await readlink(join(directory, fd)).catch(() => undefined) === path) return true
  }
  return false
}

test('concurrent decoders contend for the last slot and the loser runs after release', async t => {
  const f = await fixture(t)
  f.put('memory', '5632, 1000\n')
  await f.serve()
  const lockPath = join(f.directory, 'admission.lock')
  const gate = await open(lockPath, 'a+')
  const contenders = []
  try {
    assert.ok(linux.lockFile(gate.fd, true))
    for (const name of ['first', 'second']) {
      contenders.push({ name, ...f.start(name, [], f.pidCode(name), 'decode') })
    }
    for (const { child } of contenders) {
      const { pid } = child
      assert.ok(pid)
      await until(() => hasOpenFile(pid, lockPath))
    }
    await assert.rejects(access(f.marker('probes')), { code: 'ENOENT' })
  } finally {
    await gate.close()
  }
  const jobs = await f.wait(jobs => jobs.length === 2 && jobs.filter(job => job.state === 'running').length === 1)
  const active = jobs.find(job => job.state === 'running')
  const winner = contenders.find(item => item.name === active?.label)
  const loser = contenders.find(item => item.name !== active?.label)
  assert.ok(winner && loser)
  await until(() => existsSync(f.marker(winner.name)))
  await assert.rejects(access(f.marker(loser.name)), { code: 'ENOENT' })
  winner.child.kill()
  assert.equal((await limited(winner.done)).code, 143)
  await until(() => existsSync(f.marker(loser.name)))
  assert.deepEqual((await f.jobs()).map(job => [job.label, job.state]), [[loser.name, 'running']])
  loser.child.kill()
  assert.equal((await limited(loser.done)).code, 143)
  assert.deepEqual(await f.jobs(), [])
})

test('decoder admission accepts the historical EOF-framed snapshot without a fallback probe', async t => {
  const f = await fixture(t)
  await writeFile(f.marker('nvidia-smi'), `#!${process.execPath}\n${fs}
    fs.writeFileSync(${JSON.stringify(f.marker('fallback-probe'))}, '');
    process.exitCode = 70;`, { mode: 0o700 })
  let requests = 0
  await privateSocket(t, f, socket => {
    requests++
    socket.end('{"total_mib": 32768, "used_mib": 1000, "allocations_mib": {}}')
  })
  const result = await limited((await f.decoder('wire', [], 'process.exitCode = 7', false)).done)
  assert.equal(result.code, 7, result.err)
  assert.equal(requests, 1)
  await assert.rejects(access(f.marker('fallback-probe')), { code: 'ENOENT' })
})

test('after supervisor SIGKILL the inherited lease fd determines record lifetime', async t => {
  const f = await fixture(t)
  for (const keep of [true, false]) {
    const ready = f.marker(`ready-${keep}`)
    const stopped = f.marker(`stopped-${keep}`)
    const release = f.marker(`release-${keep}`)
    t.after(() => { if (existsSync(ready) && !existsSync(stopped)) {
      try { process.kill(Number(readFileSync(ready, 'utf8')), 'SIGKILL') } catch { /* already exited */ }
    } })
    const code = `${fs}
      const id = process.env["GPU_LEASE_ID"];
      const lease = fs.readdirSync('/proc/self/fd').map(Number).find(fd => {
        try { return fs.readlinkSync('/proc/self/fd/' + fd).endsWith(id + '.json'); } catch { return false; }
      });
      if (!lease) process.exit(99);
      if (!${keep}) fs.closeSync(lease);
      fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        fs.writeFileSync(${JSON.stringify(stopped)}, '');
      }, 20);
      setTimeout(() => process.exit(), 12000).unref();`
    const worker = f.start(`crash-${keep}`, ['--exclusive'], code)
    await until(() => existsSync(ready))
    worker.child.kill('SIGKILL')
    const exit = new Promise<void>(resolve => { worker.child.once('exit', () => { resolve() }) })
    await limited(exit)
    assert.deepEqual((await f.jobs()).map(job => job.label), keep ? [`crash-${keep}`] : [])
    await writeFile(release, '')
    await until(() => existsSync(stopped))
    await limited(worker.done)
    await f.wait(jobs => jobs.length === 0)
  }
})

test('nested decode preserves a high fd, unlinked file identity and pipe', async t => {
  if (!bin) return t.skip('Requires the packaged wrapper')
  const f = await fixture(t)
  const name = f.marker('deleted')
  const output = await open(name, 'w+')
  // libuv 1.53's posix_spawn aborts the parent when a created 'pipe' lands on a stdio
  // index above its own fd number, so the pipe is a FIFO passed in like the file.
  const fifo = f.marker('fifo')
  execFileSync('mkfifo', [fifo])
  const reader = await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
  const writer = await open(fifo, 'w')
  try {
    const original = await output.stat()
    await unlink(name)
    const code = `${fs}
      const stat = fs.fstatSync(27);
      fs.writeSync(27, 'unlinked');
      fs.writeSync(28, JSON.stringify({ ino: stat.ino, dev: stat.dev, pid: process.pid, fifo: fs.fstatSync(28).isFIFO() }));
      fs.writeSync(1, fs.readlinkSync('/proc/self/fd/27'));`
    const [program, argv] = f.invocation('decode', ['--', process.execPath, '-e', code])
    const skippedFds: StdioOptions = Array.from({ length: 24 }, () => 'ignore')
    const passed = launch(program, argv, { ...f.env, GPU_LEASE_ID: '0'.repeat(32) }, [...skippedFds, output.fd, writer.fd])
    await writer.close()
    const result = await limited(passed.done)
    assert.equal(result.code, 0, result.err)
    assert.match(result.out, /deleted \(deleted\)$/)
    const { bytesRead, buffer: data } = await reader.read(Buffer.alloc(4096), 0, 4096, null)
    assert.deepEqual(JSON.parse(data.toString('utf8', 0, bytesRead)), {
      ino: original.ino, dev: original.dev, pid: passed.child.pid, fifo: true,
    })
    const buffer = Buffer.alloc(8)
    await output.read(buffer, 0, buffer.length, 0)
    assert.equal(buffer.toString(), 'unlinked')
  } finally {
    await output.close()
    await writer.close().catch(() => undefined)
    await reader.close()
  }
})

test('two telemetry services inherit the same listener pathname and inode', async t => {
  const f = await fixture(t)
  const listener = await retainListener(f.directory)
  try {
    const original = await stat(listener.path)
    for (let restart = 0; restart < 2; restart++) {
      const service = f.activate(listener.blockingFd())
      const result = await limited(f.startCli('status', ['--json']).done)
      assert.equal(result.code, 0, result.err)
      assert.match(result.out, /"attribution_available": true/)
      const current = await stat(listener.path)
      assert.equal(current.ino, original.ino)
      assert.equal(current.dev, original.dev)
      service.child.kill()
      assert.equal((await limited(service.done)).code, 143)
    }
  } finally {
    await listener.close()
  }
})

test('socket activation rejects missing or foreign metadata and non-socket fd 3', async t => {
  const f = await fixture(t)
  const [program, argv] = f.invocation('serve-telemetry', [])
  const descriptor = await open(f.marker('regular-fd'), 'w+')
  try {
    const matrix = [
      ['unset LISTEN_PID LISTEN_FDS', undefined],
      ['LISTEN_PID=1; LISTEN_FDS=1', descriptor.fd],
      ['LISTEN_PID=$$; unset LISTEN_FDS', descriptor.fd],
      ['LISTEN_PID=$$; LISTEN_FDS=2', descriptor.fd],
      ['LISTEN_PID=$$; LISTEN_FDS=1', undefined],
      ['LISTEN_PID=$$; LISTEN_FDS=1', descriptor.fd],
    ] as const
    for (const [setup, fd] of matrix) {
      const invalid = launch(shell, ['-c', `${setup}; export LISTEN_PID LISTEN_FDS; exec "$@"`, 'activation', program, ...argv], f.env, fd ?? [])
      f.processes.push(invalid)
      const result = await limited(invalid.done, 3000)
      assert.equal(result.code, 1, result.err)
    }
  } finally {
    await descriptor.close()
  }
  await assert.rejects(access(f.marker('probes')), { code: 'ENOENT' })
})

async function mailbox(f: Fixture) {
  const orca = f.marker('orca-controlled')
  await writeFile(orca, `#!${process.execPath}\n${fs}
    const args = process.argv.slice(2);
    if (args.includes('--wait')) {
      fs.writeFileSync(${JSON.stringify(f.marker('waiter-pid'))}, String(process.pid));
      setTimeout(() => {}, 20000);
    }
    if (args.includes('--full')) fs.writeSync(1, '{"result":{"dispatchId":"fixture"}}');
    if (args.includes('send')) fs.appendFileSync(${JSON.stringify(f.marker('mail'))}, args[args.indexOf('--subject')+1] + '\\n');
  `, { mode: 0o700 })
  return { ORCA_CLI_COMMAND: orca, ORCA_AGENT_SESSION_ID: 'fixture' }
}

test('background grant mail and the advertised cancel PID preserve supported signals', async t => {
  const f = await fixture(t)
  const env = await mailbox(f)
  for (const [signal, exit] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    const holder = f.start('holder', ['--exclusive'], f.pidCode(`holder-${signal}`))
    await until(() => existsSync(f.marker(`holder-${signal}`)))
    const background = f.startCli('run', ['--exclusive', '--background', '--wake-on-grant', '--name', signal, '--log',
      f.marker(`log-${signal}`), '--', process.execPath, '-e', f.pidCode(`work-${signal}`)], env)
    const ready = await limited(background.done)
    assert.equal(ready.code, 0, ready.err)
    const coordinator = Number(/cancel with: kill (\d+)/u.exec(ready.out)?.[1])
    assert.ok(coordinator > 1)
    assert.equal((await f.jobs()).find(job => job.label === signal)?.state, 'waiting')
    holder.child.kill()
    await limited(holder.done)
    await until(() => existsSync(f.marker('mail')) && f.read('mail').includes(`granted: ${signal}`))
    await until(() => existsSync(f.marker(`work-${signal}`)))
    process.kill(coordinator, signal)
    await until(() => f.read('mail').includes(`finished: ${signal} (exit ${exit})`))
    await f.wait(jobs => jobs.length === 0)
    assert.throws(() => process.kill(Number(f.read('waiter-pid')), 0), { code: 'ESRCH' })
  }
})

test('a broken ready channel cancels a running background workload and reaps its waiter', async t => {
  const f = await fixture(t)
  const env = await mailbox(f)
  const code = `process.on('SIGTERM', () => {}); ${f.pidCode('broken-ready')}`
  const [program, argv] = f.invocation('run', ['--exclusive', '--daemon-ready-fd=3', '--orca-dispatch=fixture',
    '--log', f.marker('bad-ready-log'), '--', process.execPath, '-e', code])
  const coordinator = launch(program, argv, { ...f.env, ...env }, ['pipe'])
  f.processes.push(coordinator)
  await until(() => existsSync(f.marker('broken-ready')) && existsSync(f.marker('waiter-pid')))
  const pipe = coordinator.child.stdio[3]
  assert.ok(pipe && 'destroy' in pipe)
  pipe.destroy()
  const result = await limited(coordinator.done)
  assert.equal(result.code, 1, result.err)
  for (const marker of ['broken-ready', 'waiter-pid']) {
    assert.throws(() => process.kill(Number(f.read(marker)), 0), { code: 'ESRCH' })
  }
  assert.deepEqual(await f.jobs(), [])
})

test('workload completion cancels and reaps an in-flight fallback probe', async t => {
  const f = await fixture(t)
  const probePid = f.marker('fallback-pid')
  await writeFile(f.marker('nvidia-smi'), `#!${process.execPath}\n${fs}
    fs.writeFileSync(${JSON.stringify(probePid)}, String(process.pid));
    setTimeout(() => {}, 6000);`, { mode: 0o700 })
  let requests = 0
  await privateSocket(t, f, socket => { socket.end(++requests === 2 ? '{"error":"held probe"}' : goodTelemetry) })
  const code = `${fs}
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(f.release)})) clearInterval(timer); }, 20);`
  const workload = await f.decoder('short', [], code, false)
  await until(() => existsSync(probePid))
  f.put('release', '')
  const result = await limited(workload.done, 1500)
  assert.equal(result.code, 0, result.err)
  assert.throws(() => process.kill(Number(f.read('fallback-pid')), 0), { code: 'ESRCH' })
  assert.deepEqual(await f.jobs(), [])
})

test('an admission deadline cancels a fallback probe and frees the mutex', async t => {
  const f = await fixture(t)
  const pidFile = f.marker('probe-pid')
  await writeFile(f.marker('nvidia-smi'), `#!${process.execPath}\n${fs}
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setTimeout(() => {}, 6000);`, { mode: 0o700 })
  const run = f.start('slow probe', ['--exclusive', '--timeout=.5'], f.pidCode('unexpected'))
  await until(() => existsSync(pidFile))
  const result = await limited(run.done, 1500)
  assert.equal(result.code, 1)
  assert.match(result.err, /Timed out waiting for a GPU reservation/)
  assert.throws(() => process.kill(Number(f.read('probe-pid')), 0), { code: 'ESRCH' })
  await assert.rejects(access(f.marker('unexpected')), { code: 'ENOENT' })
  const lock = await open(join(f.directory, 'admission.lock'), 'a+')
  try { assert.ok(linux.lockFile(lock.fd, true)) } finally { await lock.close() }
})

function processGroup(pid: number): { parent: number, group: number } {
  const record = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const [, parent, group] = record.slice(record.lastIndexOf(')') + 1).trim().split(/\s+/u)
  return { parent: Number(parent), group: Number(group) }
}

function recordStop(marker: string, onStop = ''): string {
  return `for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
    fs.writeFileSync(${JSON.stringify(marker)}, signal);
    ${onStop}
  });`
}

function startChild(code: string): string {
  return `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(code)}], { stdio: 'ignore' })`
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`forwarded ${signal} reaches the whole original group after the launcher exits`, async t => {
    const f = await fixture(t)
    const leaf = `${fs} ${recordStop(f.marker('leaf-stop'), 'process.exit(0);')}
      fs.writeFileSync(${JSON.stringify(f.marker('leaf-pid'))}, String(process.pid));
      setTimeout(() => process.exit(99), 10000);`
    const intermediate = `${fs} ${recordStop(f.marker('intermediate-stop'))}
      const leaf = ${startChild(leaf)};
      leaf.once('exit', code => { process.exitCode = code ?? 1; });
      fs.writeFileSync(${JSON.stringify(f.marker('intermediate-pid'))}, String(process.pid));`
    const launcher = `${fs} ${startChild(intermediate)}.unref();
      fs.writeFileSync(${JSON.stringify(f.marker('launcher-pid'))}, String(process.pid));
      const gate = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(f.release)})) { clearInterval(gate); process.exit(0); }
      }, 15);
      setTimeout(() => process.exit(99), 10000).unref();`

    const workload = f.start('worker tree', ['--exclusive'], launcher)
    await until(() => ['leaf-pid', 'intermediate-pid', 'launcher-pid'].every(name => existsSync(f.marker(name))))
    const leader = Number(f.read('launcher-pid'))
    const middle = Number(f.read('intermediate-pid'))
    const deepest = Number(f.read('leaf-pid'))
    assert.equal(processGroup(leader).group, leader)
    assert.deepEqual(processGroup(middle), { parent: leader, group: leader })
    assert.deepEqual(processGroup(deepest), { parent: middle, group: leader })

    const next = f.start('successor', ['--exclusive'], f.pidCode('successor'))
    await f.wait(jobs => jobs.some(job => job.label === 'successor' && job.state === 'waiting'))
    f.put('release', '')
    await until(() => !existsSync(`/proc/${leader}`))
    assert.deepEqual(processGroup(middle), { parent: workload.child.pid, group: leader })
    assert.deepEqual(processGroup(deepest), { parent: middle, group: leader })
    await assert.rejects(access(f.marker('successor')), { code: 'ENOENT' })

    workload.child.kill(signal)
    const result = await limited(workload.done, 2500)
    assert.equal(result.code, 0, result.err)
    assert.equal(f.read('intermediate-stop'), signal)
    assert.equal(f.read('leaf-stop'), signal)
    await until(() => existsSync(f.marker('successor')))
    assert.deepEqual((await f.jobs()).map(job => job.label), ['successor'])
    next.child.kill()
    assert.equal((await limited(next.done)).code, 143)
    assert.deepEqual(await f.jobs(), [])
  })
}

test('a telemetry client can close its write half and still read the whole reply', async t => {
  const f = await fixture(t)
  await f.serve()
  const client = createConnection(join(f.directory, 'telemetry.sock'))
  try {
    const response = await limited(new Promise<string>((resolve, reject) => {
      let data = ''
      client.setEncoding('utf8')
      client.once('connect', () => { client.end() })
      client.on('data', (chunk: string) => { data += chunk })
      client.once('error', reject)
      client.once('end', () => { resolve(data) })
    }))
    assert.deepEqual(JSON.parse(response), JSON.parse(goodTelemetry))
    assert.equal(f.read('probes').trim().split('\n').length, 2)
  } finally {
    client.destroy()
  }
})

test('gpu-encode starts node without the caller\'s loader environment', async t => {
  if (!bin) return t.skip('Requires the packaged wrapper')
  const f = await fixture(t)
  const source = f.marker('audit.c')
  const library = f.marker('audit.so')
  const seen = f.marker('audited')
  await writeFile(source, `
    #include <fcntl.h>
    #include <link.h>
    #include <unistd.h>
    unsigned int la_version(unsigned int version) {
      char exe[4096];
      ssize_t length = readlink("/proc/self/exe", exe, sizeof exe - 1);
      int fd = open(${JSON.stringify(seen)}, O_WRONLY | O_CREAT | O_APPEND, 0600);
      if (fd >= 0 && length > 0) { exe[length] = '\\n'; write(fd, exe, (size_t)length + 1); close(fd); }
      return version;
    }`)
  execFileSync(process.env['CC'] ?? 'cc', ['-shared', '-fPIC', source, '-o', library])
  const result = await limited(launch(join(bin, 'gpu-encode'), ['--help'], { ...f.env, LD_AUDIT: library }).done)
  assert.equal(result.code, 0, result.err)
  assert.ok(existsSync(seen), 'the wrapper shell itself loads the audit library')
  const programs = readFileSync(seen, 'utf8').trim().split('\n')
  assert.ok(programs.every(program => !program.endsWith('/node')), programs.join(', '))
})
