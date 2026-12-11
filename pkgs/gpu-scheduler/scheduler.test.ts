import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { access, mkdir, open, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gpuSnapshot, hostGpuSnapshot } from './telemetry.ts'
import { bin, fixture, fs, idle, launch, limited } from './scheduler.fixture.ts'
import type { ObservedJob } from './scheduler.fixture.ts'

function running(jobs: ObservedJob[], label?: string): boolean {
  return jobs.some(job => job.state === 'running' && (label === undefined || job.label === label))
}

test('help and usage errors identify the installed commands', async t => {
  const f = await fixture(t)
  for (const [action, command] of [
    ['run', 'gpu-run'], ['game', 'gpu-game'], ['decode', 'gpu-decode'], ['encode', 'gpu-encode'],
    ['status', 'gpu-status'], ['serve-telemetry', 'gpu-scheduler-telemetry'],
  ] as const) {
    const result = await limited(f.startCli(action, ['--help']).done)
    assert.equal(result.code, 0, result.err)
    assert.ok(result.out.startsWith(`usage: ${command} `))
  }
  const invalid = await limited(f.startCli('run', ['--vram=bad']).done)
  assert.equal(invalid.code, 2)
  assert.ok(invalid.err.startsWith('usage: gpu-run '))
  assert.match(invalid.err, /^gpu-run: error:/m)
})

test('host attribution permits active models to share across clients', async t => {
  const f = await fixture(t)
  await f.serve()
  f.start('large', ['--vram', '24GiB'], f.pidCode('worker-pid'))
  await f.wait(() => existsSync(f.marker('worker-pid')))
  f.put('memory', '32768, 21504\n')
  f.put('compute', `GPU-test, ${f.read('worker-pid')}, 20480\n`)
  f.start('small', ['--vram', '2GiB'])
  const jobs = await f.wait(jobs => jobs.length === 2 && jobs.every(job => job.state === 'running'))
  assert.equal(jobs.find(job => job.label === 'large')?.allocated_mib, 20480)
})

test('missing process metrics and unreadable process environments earn no credit', async t => {
  const f = await fixture(t)
  await f.serve()
  f.put('memory', '32768, 26000\n')
  f.put('compute', 'GPU-test, 999999999, 20000\nGPU-other, 1, 20000\nGPU-test, 1, [N/A]\n')
  const result = await limited(f.start('blocked', ['--vram', '8GiB', '--timeout', '0.1']).done)
  assert.equal(result.code, 1)
  assert.match(result.err, /insufficient/)
})

test('invalid attribution falls back to aggregate usage', async t => {
  const f = await fixture(t)
  await f.serve()
  f.put('compute', 'malformed telemetry\n')
  const result = await limited(f.startCli('status', ['--json']).done)
  assert.equal(result.code, 0, result.err)
  const status: unknown = JSON.parse(result.out)
  assert.ok(typeof status === 'object' && status && 'memory' in status)
  assert.deepEqual(status.memory, {
    total_mib: 32768, used_mib: 1000, headroom_mib: 4096, attributed_mib: 0, attribution_available: false,
  })
})

test('shared jobs run together and later jobs wait behind exclusive reservations', async t => {
  const f = await fixture(t)
  const one = f.start('one', ['--vram', '4GiB'])
  await f.wait(jobs => running(jobs, 'one'))
  const two = f.start('two', ['--vram', '4GiB'])
  await f.wait(jobs => jobs.length === 2 && running(jobs, 'two'))
  const video = f.start('video', ['--exclusive'])
  await f.wait(jobs => jobs.some(job => job.label === 'video' && job.state === 'waiting'))
  const later = f.start('later', ['--vram', '1GiB'])
  await f.wait(jobs => jobs.length === 4)
  one.child.kill()
  two.child.kill()
  await limited(Promise.all([one.done, two.done]))
  const observed = await f.wait(jobs => running(jobs, 'video'))
  assert.equal(observed.find(job => job.label === 'later')?.state, 'waiting')
  video.child.kill()
  await limited(video.done)
  await f.wait(jobs => jobs.length === 1 && running(jobs, 'later'))
  later.child.kill()
  await limited(later.done)
  assert.deepEqual(await f.jobs(), [])
})

test('games skip admission while exclusive leases and unleased VRAM hold the GPU', async t => {
  const f = await fixture(t)
  const active = f.start('active', ['--exclusive'])
  await f.wait(jobs => running(jobs, 'active'))
  f.put('memory', '32768, 30000\n')
  const video = f.start('video', ['--exclusive'])
  await f.wait(jobs => jobs.length === 2)
  const game = f.start('game', [], `${fs}
    fs.writeFileSync(${JSON.stringify(f.marker('lease'))}, process.env.GPU_LEASE_ID ?? ''); ${idle}`, 'game')
  const second = f.start('second-game', [], idle, 'game')
  const observed = await f.wait(jobs => running(jobs, 'game') && running(jobs, 'second-game'))
  assert.equal(observed.find(job => job.label === 'active')?.state, 'running')
  assert.equal(observed.find(job => job.label === 'video')?.state, 'waiting')
  await f.wait(() => existsSync(f.marker('lease')))
  assert.equal(f.read('lease'), observed.find(job => job.label === 'game')?.id)
  f.put('memory', '32768, 1000\n')
  for (const holder of [active, video]) {
    holder.child.kill()
    await limited(holder.done)
  }
  const shared = f.start('shared', ['--vram', '1GiB'])
  await f.wait(jobs => jobs.length === 3)
  second.child.kill()
  await limited(second.done)
  await delay(300)
  const waiting = (await f.jobs()).find(job => job.label === 'shared')
  assert.equal(waiting?.state, 'waiting')
  assert.match(waiting.reason ?? '', /exclusive workload/)
  game.child.kill()
  await limited(game.done)
  await f.wait(jobs => jobs.length === 1 && running(jobs, 'shared'))
  shared.child.kill()
  await limited(shared.done)
})

test('dead waiters are reaped', async t => {
  const f = await fixture(t)
  f.start('active', ['--exclusive'])
  await f.wait(jobs => running(jobs))
  const waiter = f.start('cancelled', ['--exclusive'])
  await f.wait(jobs => jobs.length === 2)
  waiter.child.kill('SIGKILL')
  await limited(waiter.done)
  assert.deepEqual((await f.jobs()).map(job => job.label), ['active'])
})

test('unavailable telemetry fails closed and times out', async t => {
  const f = await fixture(t)
  f.put('memory', 'not available')
  const blocked = f.start('blocked', ['--exclusive', '--timeout', '0.1'],
    `${fs} fs.writeFileSync(${JSON.stringify(f.marker('started'))}, '');`)
  const result = await limited(blocked.done)
  assert.equal(result.code, 1)
  assert.match(result.err, /telemetry unavailable/)
  await assert.rejects(access(f.marker('started')), { code: 'ENOENT' })
  assert.deepEqual(await f.jobs(), [])
})

test('decoding is refused without attribution', async t => {
  const f = await fixture(t)
  const result = await limited((await f.decoder('decoder', [], idle, false)).done)
  assert.equal(result.code, 75)
  assert.match(result.err, /attribution is unavailable/)
  assert.deepEqual(await f.jobs(), [])
})

test('running decoders stop when attribution is lost', async t => {
  const f = await fixture(t)
  const decoder = await f.decoder('decoder')
  await f.wait(jobs => running(jobs))
  f.put('compute', 'malformed telemetry\n')
  f.put('memory', '32768, 32000\n')
  const result = await limited(decoder.done)
  assert.equal(result.code, 75)
  assert.match(result.err, /attribution is unavailable/)
})

test('decoders reserve the last capacity atomically', async t => {
  const f = await fixture(t)
  f.put('memory', '32768, 30000\n')
  const first = await f.decoder('first')
  await f.wait(jobs => running(jobs, 'first'))
  const result = await limited((await f.decoder('second', ['--timeout', '0.3'])).done)
  assert.equal(result.code, 75)
  assert.match(result.err, /insufficient.*\n.*decode on the CPU/)
  first.child.kill()
  await limited(first.done)
  assert.deepEqual(await f.jobs(), [])
})

test('running decoders hold off exclusive admission', async t => {
  const f = await fixture(t)
  const decoder = await f.decoder('decoder')
  await f.wait(jobs => running(jobs))
  const video = f.start('video', ['--exclusive'])
  const observed = await f.wait(jobs => jobs.length === 2)
  const queued = observed.find(job => job.label === 'video')
  assert.equal(queued?.state, 'waiting')
  assert.match(queued.reason ?? '', /active shared/)
  const result = await limited((await f.decoder('later', ['--timeout', '0.3'])).done)
  assert.equal(result.code, 75)
  assert.match(result.err, /behind video/)
  decoder.child.kill()
  await limited(decoder.done)
  await f.wait(jobs => jobs.length === 1 && running(jobs, 'video'))
  video.child.kill()
  await limited(video.done)
})

test('exclusive workloads block new decoders', async t => {
  const f = await fixture(t)
  f.start('video', ['--exclusive'])
  await f.wait(jobs => running(jobs))
  const result = await limited((await f.decoder('decoder', ['--timeout', '0.3'])).done)
  assert.equal(result.code, 75)
  assert.match(result.err, /exclusive workload/)
})

test('games leave running decoders alone', async t => {
  const f = await fixture(t)
  const decoder = await f.decoder('decoder')
  await f.wait(jobs => running(jobs, 'decoder'))
  f.start('game', [], idle, 'game')
  await f.wait(jobs => running(jobs, 'game'))
  await delay(1000)
  assert.ok(running(await f.jobs(), 'decoder'))
  decoder.child.kill()
  await limited(decoder.done)
})

test('decoders stop when their observed use exceeds their reservation', async t => {
  const f = await fixture(t)
  const decoder = await f.decoder('heavy', [], f.pidCode('decoder-pid'))
  await f.wait(() => existsSync(f.marker('decoder-pid')))
  f.put('memory', '32768, 6000\n')
  f.put('compute', `GPU-test, ${f.read('decoder-pid')}, 2000\n`)
  const result = await limited(decoder.done)
  assert.equal(result.code, 75)
  assert.match(result.err, /over the 1536 MiB decode budget/)
})

test('decode inside a lease replaces its process directly', async t => {
  const f = await fixture(t)
  const id = '0'.repeat(32)
  const child = f.startCli('decode', ['--', process.execPath, '-e',
    `${fs} fs.writeSync(1, String(process.pid)); process.exitCode = process.env["GPU_LEASE_ID"] === '${id}' ? 7 : 1`],
  { GPU_LEASE_ID: id })
  const result = await limited(child.done)
  assert.equal(result.code, 7)
  assert.equal(result.out, String(child.child.pid))
  assert.deepEqual(await f.jobs(), [])
})

test('direct decode keeps descriptors inherited by the wrapper', async t => {
  if (!bin) return t.skip('Requires a packaged gpu-decode wrapper')
  const f = await fixture(t)
  const id = '0'.repeat(32)
  const [program, argv] = f.invocation('decode', ['--', process.execPath, '-e',
    `${fs} fs.writeSync(3, 'fixture');`])
  const output = await open(f.marker('inherited'), 'w')
  try {
    const result = await limited(launch(program, argv, { ...f.env, GPU_LEASE_ID: id }, output.fd).done)
    assert.equal(result.code, 0, result.err)
  } finally {
    await output.close()
  }
  assert.equal(f.read('inherited'), 'fixture')
})

test('decoder preserves exit status and passes down its lease', async t => {
  const f = await fixture(t)
  const result = await limited((await f.decoder('exit', [],
    'process.exit(process.env["GPU_LEASE_ID"]?.length === 32 ? 5 : 1)')).done)
  assert.equal(result.code, 5)
  assert.deepEqual(await f.jobs(), [])
})

test('foreground run preserves exit status and signals', async t => {
  const f = await fixture(t)
  assert.equal((await limited(f.start('exit', ['--exclusive'], 'process.exit(7)').done)).code, 7)
  const running = f.start('signal', ['--exclusive'], f.pidCode('running'))
  await f.wait(() => existsSync(f.marker('running')))
  running.child.kill()
  assert.equal((await limited(running.done)).code, 143)
})

test('kill-after reaps stubborn processes even in other sessions', async t => {
  const f = await fixture(t)
  const pids = JSON.stringify(f.marker('pids'))
  const stubborn = `${fs} process.on('SIGTERM', () => {}); fs.appendFileSync(${pids}, process.pid + '\\n'); ${idle}`
  const parent = `const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], { detached: true, stdio: 'ignore' }).unref();
    ${stubborn}`
  const process = f.start('stubborn', ['--exclusive', '--kill-after', '1.5'], parent)
  await f.wait(() => existsSync(f.marker('pids')) && f.read('pids').trim().split('\n').length === 2)
  const started = performance.now()
  process.child.kill()
  await delay(500)
  assert.equal(process.child.exitCode, null)
  assert.equal((await f.jobs())[0]?.state, 'running')
  await limited(process.done)
  assert.ok(performance.now() - started >= 1500)
  for (const pid of f.read('pids').trim().split('\n').map(Number)) {
    assert.throws(() => globalThis.process.kill(pid, 0), { code: 'ESRCH' })
  }
  assert.deepEqual(await f.jobs(), [])
})

test('a detached worker holds its reservation after the launcher exits', async t => {
  const f = await fixture(t)
  const code = `${fs} fs.writeFileSync(${JSON.stringify(f.marker('ready'))}, '');
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(f.release)})) clearInterval(timer); }, 50);
    setTimeout(() => process.exit(), 30000).unref();`
  const launcher = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(code)}],
    { detached: true, stdio: 'ignore' }).unref();`
  const process = f.start('detached', ['--exclusive'], launcher)
  await f.wait(() => existsSync(f.marker('ready')))
  assert.equal(process.child.exitCode, null)
  assert.equal((await f.jobs())[0]?.state, 'running')
  f.put('release', '')
  assert.equal((await limited(process.done)).code, 0)
  assert.deepEqual(await f.jobs(), [])
})

test('background reservations hold the Orca waiter and report the result', async t => {
  const f = await fixture(t)
  const orca = f.marker('orca')
  await writeFile(orca, `#!${process.execPath}\n${fs}
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(f.marker('orca-calls'))}, JSON.stringify(args) + '\\n');
    if (args.includes('--wait')) setTimeout(() => {}, 30000);
    if (args.includes('--full')) process.stdout.write('{"ok":true,"result":{"dispatchId":"ctx_test"}}');
  `, { mode: 0o700 })
  const code = `${fs} process.stdout.write('rendered\\n');
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(f.release)})) clearInterval(timer); }, 50);
    setTimeout(() => process.exit(), 30000).unref();`
  const calls = () => existsSync(f.marker('orca-calls'))
    ? f.read('orca-calls').trim().split('\n').map(line => {
      const args: unknown = JSON.parse(line)
      assert.ok(Array.isArray(args) && args.every(arg => typeof arg === 'string'))
      return args as string[]
    })
    : []
  const reservation = f.startCli('run', [
    '--exclusive', '--background', '--name', 'render', '--log', f.marker('log'), '--', process.execPath, '-e', code,
  ], { ORCA_CLI_COMMAND: orca, ORCA_AGENT_SESSION_ID: 'session' })
  const result = await limited(reservation.done)
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /ctx_test/)
  assert.equal((await f.jobs())[0]?.state, 'running')
  const waiter = calls().find(args => args.includes('--wait'))
  assert.equal(waiter?.[waiter.indexOf('--types') + 1], 'merge_ready')
  f.put('release', '')
  await f.wait(() => calls().some(args => args.includes('send')))
  const send = calls().find(args => args.includes('send'))
  assert.ok(send)
  assert.equal(send[send.indexOf('--to') + 1], 'dispatch:ctx_test')
  assert.equal(send[send.indexOf('--from') + 1], 'orca_session_id:session')
  assert.match(send[send.indexOf('--subject') + 1] ?? '', /exit 0/)
  assert.match(send[send.indexOf('--body') + 1] ?? '', /rendered/)
  await f.wait(jobs => jobs.length === 0)
})

test('background refuses when there is no Orca worker', async t => {
  const f = await fixture(t)
  const result = await limited(f.start('render', ['--exclusive', '--background']).done)
  assert.equal(result.code, 1)
  assert.match(result.err, /Orca worker/)
  assert.deepEqual(await f.jobs(), [])
})

test('a sandbox with no shared lease directory fails closed', async t => {
  const f = await fixture(t)
  const result = await limited(f.startCli('status', ['--json'], { AGENT_SANDBOX_INSTANCE: '' }).done)
  assert.equal(result.code, 1)
  assert.match(result.err, /not mounted/)
  await assert.rejects(access(f.directory), { code: 'ENOENT' })
})

test('telemetry counts unique workers on the selected GPU', async t => {
  const f = await fixture(t)
  f.put('compute', 'GPU-test, 123, 4096\nGPU-test, 456, 2048\nGPU-test, 123, 4096\nGPU-other, 123, 9999\n')
  f.put('memory', '32768, 8000\n')
  const original = process.env["PATH"]
  process.env["PATH"] = f.env.PATH
  try {
    const id = 'a'.repeat(32)
    const snapshot = await hostGpuSnapshot(async () => id)
    assert.deepEqual(snapshot.allocations_mib, { [id]: 6144 })
    assert.deepEqual(await gpuSnapshot(f.directory), { memory: [32768, 8000], allocations: null })
  } finally {
    process.env["PATH"] = original
  }
})

test('the socket protocol rejects integral floats and oversize messages', async t => {
  const f = await fixture(t)
  await mkdir(f.directory)
  const messages = [
    '{"total_mib":32768,"used_mib":1000.0,"allocations_mib":{}}',
    `${' '.repeat(1024 * 1024)}{"total_mib":32768,"used_mib":1000,"allocations_mib":{}}`,
  ]
  const server = createServer(socket => {
    socket.on('error', () => { socket.destroy() })
    socket.end(messages.shift() ?? '')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(join(f.directory, 'telemetry.sock'), resolve)
  })
  try {
    for (let sample = 0; sample < 2; sample++) {
      const result = await limited(f.startCli('status', ['--json']).done)
      assert.equal(result.code, 0, result.err)
      assert.match(result.out, /"attribution_available": false/)
    }
  } finally {
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  }
})

test('a shared waiter becomes visible behind an exclusive holder and runs after release', async t => {
  const f = await fixture(t)
  await f.serve()
  const holder = f.start('holder', ['--exclusive'], f.pidCode('holder'))
  await f.wait(jobs => running(jobs, 'holder') && existsSync(f.marker('holder')))
  const waiter = f.start('waiter', ['--vram', '1GiB'], f.pidCode('waiter'))
  const blocked = await f.wait(jobs => jobs.some(job => job.label === 'waiter' && job.state === 'waiting'))
  assert.match(blocked.find(job => job.label === 'waiter')?.reason ?? '', /exclusive workload/)
  await assert.rejects(access(f.marker('waiter')), { code: 'ENOENT' })
  holder.child.kill()
  assert.equal((await limited(holder.done)).code, 143)
  await f.wait(jobs => running(jobs, 'waiter'))
  waiter.child.kill()
  assert.equal((await limited(waiter.done)).code, 143)
  assert.deepEqual(await f.jobs(), [])
})

test('--model asks local-models to stage while queued, and a refused request still runs the job', async t => {
  const f = await fixture(t)
  await f.serve()
  await writeFile(join(f.root, 'local-models'), `#!${process.execPath}\n${fs}
fs.appendFileSync(${JSON.stringify(f.marker('stage'))}, process.argv.slice(2).join(' ') + '\\n');
`, { mode: 0o700 })
  const code = `${fs} fs.writeFileSync(${JSON.stringify(f.marker('ran'))}, 'yes')`
  const result = await limited(f.start('staged', ['--vram', '1GiB', '--model', 'hy-pano-2.0', '--model=a,b,a'], code).done)
  assert.equal(result.code, 0, result.err)
  assert.equal(f.read('stage'), 'stage hy-pano-2.0 a b\n')
  assert.equal(f.read('ran'), 'yes')
  await writeFile(join(f.root, 'local-models'), `#!${process.execPath}\nprocess.exit(1)\n`, { mode: 0o700 })
  const refused = await limited(f.start('refused', ['--vram', '1GiB', '--model', 'hy-pano-2.0'], code).done)
  assert.equal(refused.code, 0, refused.err)
  const invalid = await limited(f.startCli('run', ['--vram', '1GiB', '--model', '../x', '--', 'true']).done)
  assert.equal(invalid.code, 2)
  assert.match(invalid.err, /invalid model alias/u)
})

test("a game stream's encoder runs beside a game, once per sandbox, and only its own program", async t => {
  const f = await fixture(t)
  const game = f.start('game', [], idle, 'game')
  await f.wait(jobs => running(jobs, 'game'))
  const queued = f.start('model', ['--vram', '1GiB'])
  await f.wait(jobs => jobs.length === 2)
  const encoder = await f.encoder('{"encoder":"av1_nvenc"}', ['--name', 'av1_nvenc'])
  const observed = await f.wait(jobs => running(jobs, 'game stream encoder (av1_nvenc)'))
  const lease = observed.find(job => job.label === 'game stream encoder (av1_nvenc)') as ObservedJob & Record<string, unknown>
  assert.deepEqual([lease['mode'], lease['vram_mib'], lease['encode'], lease['origin']], ['shared', 1024, true, 'sandbox-a'])
  assert.equal(observed.find(job => job.label === 'model')?.state, 'waiting')
  await f.wait(() => existsSync(f.marker('encode')))
  assert.deepEqual(JSON.parse(f.read('encode')), { lease: lease.id, args: ['encode', '{"encoder":"av1_nvenc"}'] })

  const again = await limited((await f.encoder('{}', ['--timeout', '0.3'])).done)
  assert.equal(again.code, 75)
  assert.match(again.err, /sandbox-a already holds a game stream encoder/)
  assert.match(again.err, /encode on the CPU/)
  const extra = await limited(f.startCli('encode', ['--', '{}', 'nvidia-smi']).done)
  assert.equal(extra.code, 2)

  for (const holder of [encoder, game, queued]) {
    holder.child.kill()
    await limited(holder.done)
  }
})

test('an encoder left from a game gives way to the exclusive request it holds up, then waits behind it', async t => {
  const f = await fixture(t)
  const game = f.start('game', [], idle, 'game')
  await f.wait(jobs => running(jobs, 'game'))
  const encoder = await f.encoder('{}', ['--name', 'av1_nvenc'])
  await f.wait(jobs => running(jobs, 'game stream encoder (av1_nvenc)'))
  const model = f.start('model', ['--exclusive'])
  await f.wait(jobs => jobs.some(job => job.label === 'model'))
  await delay(2500)
  assert.ok(running(await f.jobs(), 'game stream encoder (av1_nvenc)'))
  game.child.kill()
  await limited(game.done)
  const stopped = await limited(encoder.done, 15000)
  assert.equal(stopped.code, 75)
  assert.match(stopped.err, /gpu-encode: stopped: model is waiting for the GPU the encoder holds; encode on the CPU/)
  await f.wait(jobs => running(jobs, 'model'))
  const again = await limited((await f.encoder('{}', ['--timeout', '0.3'])).done)
  assert.equal(again.code, 75)
  assert.match(again.err, /waiting: an exclusive workload holds the GPU/)
  model.child.kill()
  await limited(model.done)
})

test('an encoder does not jump an exclusive lease that is not a game', async t => {
  const f = await fixture(t)
  const holder = f.start('model', ['--exclusive'])
  await f.wait(jobs => running(jobs, 'model'))
  const result = await limited((await f.encoder('{}', ['--timeout', '0.3'])).done)
  assert.equal(result.code, 75)
  assert.match(result.err, /waiting: an exclusive workload holds the GPU/)
  assert.ok(!existsSync(f.marker('encode')))
  holder.child.kill()
  await limited(holder.done)
})
