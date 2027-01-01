import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { z } from 'zod'

import { catalogSchema, viewIdentity } from '../catalog.ts'
import type { Entry } from '../catalog.ts'
import { lockFile, tryLockExisting } from '../storage.ts'
import { evictIdle, leaseCachedModels, retireSSD, sandboxModels, selectModels, tidyTiers, tierLock, tierReport } from '../tier-cache.ts'
import { usageSchema } from '../tier-policy.ts'
import { blob, catalog, cli, deploy, entry, file, fixture, model, reconcile, revision, until, write } from './fixtures.ts'

async function directoryIdentity(path: string): Promise<string> {
  const { dev, ino } = await stat(path, { bigint: true })
  return `${dev}:${ino}`
}

function sample(name: string, overrides: Partial<Entry> = {}): Entry {
  return entry([file('model.bin', model, { target: `${name}.bin` })], overrides)
}

async function tiers(t: TestContext, options: { scratch?: number; install?: number; mountScratch?: boolean } = {}) {
  let mediaMounted = true
  let checksUntilOffline: number | undefined
  const f = await fixture(t)
  const scratchMount = options.mountScratch ? f.sibling('scratch-mount') : undefined
  const scratch = scratchMount === undefined ? f.sibling('scratch') : join(scratchMount, 'models')
  const stores = { media: f.sibling('media'), scratch, install: f.sibling('install') }
  for (const path of Object.values(stores)) await mkdir(path, { recursive: true })
  const legacy = f.sibling('legacy')
  const retainedBytes = Buffer.from('retained bytes')
  const retained = file('retained.bin', retainedBytes)
  const copyOptions = { freeBytes: 0, modelBelowBytes: 100 }
  const value = catalog({
    alpha: sample('alpha'),
    beta: sample('beta'),
    gamma: sample('gamma'),
    pinned: sample('pinned', { cachePinned: true, cacheTier: 'scratch' }),
    giant: entry([file('giant.bin', Buffer.alloc(100))]),
    streamed: sample('streamed', { cacheTier: 'media' }),
    bundle: entry([], { dependencies: ['alpha', 'beta'], views: { a: 'alpha', b: 'beta' } }),
    retained: entry([retained], { enabled: false }),
  }, {
    stores: { ...stores, legacy },
    defaultStore: 'media',
    mountedStores: ['media'],
    storeMounts: { media: { source: 'fixture:/models', types: ['nfs4'] } },
    cacheTiers: {
      scratch: {
        ...copyOptions, store: 'scratch', maxBytes: options.scratch ?? 100,
        ...(scratchMount === undefined ? {} : {
          mount: scratchMount, mountSpec: { source: 'fixture-scratch-uuid', types: ['ext4'] },
        }),
      },
      install: { ...copyOptions, store: 'install', maxBytes: options.install ?? 100, modelBelowBytes: 50 },
    },
  })
  f.files.set('giant.bin', Buffer.alloc(100))
  await write(blob(f, retained, legacy), retainedBytes)
  const identifyMount = async (path: string): Promise<string | undefined> => {
    if (path !== stores.media) return undefined
    if (checksUntilOffline !== undefined) {
      checksUntilOffline -= 1
      if (checksUntilOffline <= 0) mediaMounted = false
    }
    return mediaMounted ? String((await stat(path)).ino) : undefined
  }
  await deploy(f.root, value)
  assert.equal(await reconcile(f, value, { mountIdentity: identifyMount }), true, f.logs.join('\n'))
  const retainedMediaPath = join(stores.media, 'huggingface', 'models--fixture--model', 'snapshots',
    retained.revision, retained.path)
  assert.equal(await readFile(retainedMediaPath, 'utf8'), retainedBytes.toString())

  const acquire = async (alias: string) => selectModels(f.root, value, { aliases: [alias] }, identifyMount)
  const load = async (alias: string): Promise<string> => {
    const selection = await acquire(alias)
    try {
      const path = selection.paths.get(alias)
      assert(path !== undefined)
      return path
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  }
  return {
    f, stores, scratchMount, acquire, load,
    publish: async (entries: Record<string, Entry>) => {
      const next = { ...value, entries: { ...value.entries, ...entries } }
      await deploy(f.root, next)
      return reconcile(f, next, { mountIdentity: identifyMount })
    },
    acquireMany: async (aliases: readonly string[]) => selectModels(f.root, value, { aliases }, identifyMount),
    acquireGenerated: async (path: string) =>
      selectModels(f.root, value, { aliases: [], generated: path }, identifyMount),
    unmount: (): void => { mediaMounted = false },
    unmountAfter: (checks: number): void => { checksUntilOffline = checks },
  }
}

test('SSD retirement previews and removes only archived copies after the lease closes', async t => {
  const { f, stores } = await tiers(t)
  const deployed = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const alias = 'dory-1.0-4b'
  const retained = file('model.safetensors', model, { repository: 'nvidia/NVIDIA-Nemotron-Labs-Dory1.0-4B-BF16' })
  const key = viewIdentity(entry([retained]), {})
  const filename = retained.path
  const view = join(f.root, 'views', alias, key)
  const archive = join(stores.media, 'huggingface', 'models--nvidia--NVIDIA-Nemotron-Labs-Dory1.0-4B-BF16',
    'snapshots', revision, filename)
  await write(archive, model)
  await mkdir(view, { recursive: true })
  await symlink(archive, join(view, filename))
  await symlink(view, join(f.root, 'source-by-name', alias))
  const scratch = join(stores.scratch, 'tier-cache', `${alias}-${key}`)
  const marker = join(scratch, 'manifest.json')
  await write(join(scratch, 'model', filename), model)
  await write(marker, JSON.stringify({ alias, key, bytes: model.length, pinned: false, inventory: { [filename]: model.length } }))
  await symlink(join(scratch, 'model'), join(f.root, 'by-name', alias))
  const lease = await tryLockExisting(marker, 'try-shared')
  assert(lease)
  const log = (message: string) => f.logs.push(message)
  const mount = async (path: string) => path === stores.media ? 'media' : undefined
  try {
    assert.equal(await retireSSD(f.root, deployed, 'apply', log, mount), false)
    assert.equal(await readFile(join(scratch, 'model', filename), 'utf8'), model.toString())
  } finally {
    await lease.close()
  }
  assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), true)
  assert.match(f.logs.join('\n'), /would remove .*tier-cache\/dory-1\.0-4b-/u)
  assert.equal(await readFile(join(scratch, 'model', filename), 'utf8'), model.toString())
  assert.equal(await retireSSD(f.root, deployed, 'apply', log, mount), true)
  await assert.rejects(stat(scratch), { code: 'ENOENT' })
  await assert.rejects(readlink(join(f.root, 'by-name', alias)), { code: 'ENOENT' })
  assert.deepEqual(await readFile(archive), model)
})

test('SSD retirement waits for the last VecShape consumer and limits geometry cleanup to retired repositories', async t => {
  const { f, stores } = await tiers(t)
  const deployed = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const mount = async (path: string) => path === stores.media ? 'media' : undefined
  const messages: string[] = []
  const log = (message: string) => messages.push(message)
  const active = catalog({
    vecshape: sample('shape', { enabled: false }),
    consumer: entry([], { dependencies: ['vecshape'] }),
  })
  assert.equal(await retireSSD(f.root, active, 'preview', log, mount), false)
  assert.match(messages.join('\n'), /deploy the catalog/u)

  const retired = ['wushuang98--VecShape', 'tencent--Hunyuan3D-2', 'tencent--Hunyuan3D-2mv']
  for (const repo of [...retired, 'wushuang98--Direct3D-V3-1.1', 'microsoft--TRELLIS.2-4B']) {
    const path = join('huggingface', `models--${repo}`, 'snapshots', revision, 'weights.bin')
    await write(join(stores.install, path), model)
    await write(join(stores.media, path), model)
  }
  assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), true)
  const removals = messages.filter(message => message.includes('would remove'))
  assert.equal(removals.length, retired.length)
  for (const repo of retired) assert(removals.some(message => message.includes(`models--${repo}/`)))
})

test('SSD retirement verifies legacy Fortuna files and preserves shared RIFE', async t => {
  const { f, stores } = await tiers(t)
  const deployed = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const repo = join('huggingface', 'models--x0unmaze--gmfss', 'snapshots', revision, 'union')
  for (const name of ['feat.pkl', 'fusionnet.pkl', 'rife.pkl']) {
    await write(join(stores.media, repo, name), model)
    await write(join(stores.install, repo, name), name === 'fusionnet.pkl' ? Buffer.alloc(model.length - 1) : model)
  }
  const mount = async (path: string) => path === stores.media ? 'media' : undefined
  assert.equal(await retireSSD(f.root, deployed, 'apply', () => {}, mount), false)
  await assert.rejects(stat(join(stores.install, repo, 'feat.pkl')), { code: 'ENOENT' })
  assert.deepEqual(await readFile(join(stores.install, repo, 'fusionnet.pkl')), Buffer.alloc(model.length - 1))
  assert.deepEqual(await readFile(join(stores.install, repo, 'rife.pkl')), model)
  assert.deepEqual(await readFile(join(stores.media, repo, 'feat.pkl')), model)
})

test('retire-ssd reclaims linked SSD payload blocks and keeps archives, shared blobs and readers', async t => {
  const { f, stores } = await tiers(t)
  const deployed = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const alias = 'gmfss-fortuna'
  const repo = 'huggingface/models--x0unmaze--gmfss'
  const union = join(repo, 'snapshots', revision, 'union')
  const mount = async (path: string) => path === stores.media ? 'media' : undefined
  const bytes = Buffer.alloc(64 * 1024, 19)
  const blob = join(stores.scratch, repo, 'blobs', '1'.repeat(64))
  const imported = join(stores.scratch, 'files', '2'.repeat(64), 'imported')
  const shared = join(stores.scratch, 'files', '3'.repeat(64), 'imported')
  const outside = f.sibling('outside')
  for (const path of [blob, imported, shared, outside]) await write(path, bytes)
  await mkdir(join(stores.scratch, union), { recursive: true })
  for (const [name, target] of [
    ['feat.pkl', '../../../blobs/' + '1'.repeat(64)], ['flownet.pkl', imported],
    ['metric.pkl', shared], ['rife.pkl', shared], ['fusionnet.pkl', outside],
  ] as const) {
    await symlink(target, join(stores.scratch, union, name))
    await write(join(stores.media, union, '.payload-' + name, 'data'), bytes)
    await symlink('.payload-' + name + '/data', join(stores.media, union, name))
  }
  const before = (await lstat(blob)).blocks + (await lstat(imported)).blocks
  assert(before > 0)
  const log = (message: string) => f.logs.push(message)
  const lease = await lockFile(join(f.root, '.state', 'tier-leases', alias), 'shared')
  assert(lease)
  assert.equal(await retireSSD(f.root, deployed, 'apply', log, mount), false)
  assert.match(f.logs.join('\n'), /active lease/u)
  await lease.close()
  const reader = await open(imported, 'r')
  assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), false)
  assert.match(f.logs.join('\n'), /would reclaim .*blobs/u)
  assert.match(f.logs.join('\n'), /payload is open or mapped/u)
  assert((await lstat(blob)).isFile())
  await reader.close()
  assert.equal(await retireSSD(f.root, deployed, 'apply', log, mount), false)
  assert((await lstat(blob)).isSymbolicLink())
  assert((await lstat(imported)).isSymbolicLink())
  assert((await lstat(blob)).blocks + (await lstat(imported)).blocks < before)
  assert((await lstat(shared)).isFile())
  assert.deepEqual(await readFile(outside), bytes)
  assert.deepEqual(await readFile(join(stores.scratch, union, 'feat.pkl')), bytes)
  assert.deepEqual(await readFile(join(stores.media, union, 'flownet.pkl')), bytes)
  f.logs.length = 0
  assert.equal(await retireSSD(f.root, deployed, 'apply', log, mount), false)
  assert.doesNotMatch(f.logs.join('\n'), /reclaimed/u)
  assert.match(f.logs.join('\n'), /kept .*SSD payload also referenced by .*rife\.pkl/u)
  assert.match(f.logs.join('\n'), /unmanaged payload/u)
})

test('retire-ssd treats a verified independent catalog match as intentional retention', async t => {
  const { f, stores } = await tiers(t)
  const deployed = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const bytes = Buffer.from('protected payload')
  const dependency = file('model.safetensors', bytes, { repository: 'fixture/active' })
  deployed.entries['protected-model'] = entry([dependency])
  const digest = dependency.sha256
  assert(digest)
  const retired = join('huggingface', 'models--x0unmaze--gmfss', 'snapshots', revision, 'union')
  const active = join(stores.media, 'huggingface', 'models--fixture--active', 'snapshots', revision, dependency.path)
  const protectedBlob = join(stores.scratch, 'huggingface', 'models--x0unmaze--gmfss', 'blobs', digest)
  const exclusiveBlob = join(stores.scratch, 'files', 'f'.repeat(64), 'imported')
  for (const [name, payload] of [['feat.pkl', protectedBlob], ['flownet.pkl', exclusiveBlob]] as const) {
    await write(payload, bytes)
    await write(join(stores.media, retired, name), bytes)
    const snapshot = join(stores.scratch, retired, name)
    await mkdir(dirname(snapshot), { recursive: true })
    await symlink(payload, snapshot)
  }
  const mount = async (path: string) => path === stores.media ? 'media' : undefined
  const log = (message: string) => f.logs.push(message)
  assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), false)
  assert.match(f.logs.join('\n'), /catalog digest match for protected-model could not be verified/u)
  await write(active, bytes)
  f.logs.length = 0
  assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), true)
  assert.match(f.logs.join('\n'), /kept .*catalog digest matches verified files for protected-model/u)
  assert.match(f.logs.join('\n'), /would reclaim/u)
  assert.equal(await retireSSD(f.root, deployed, 'apply', log, mount), true)
  assert((await lstat(protectedBlob)).isFile())
  assert((await lstat(exclusiveBlob)).isSymbolicLink())
  const reader = await open(protectedBlob, 'r')
  try {
    assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), false)
    assert.match(f.logs.join('\n'), /payload is open or mapped/u)
  } finally {
    await reader.close()
  }
  f.logs.length = 0
  assert.equal(await retireSSD(f.root, deployed, 'preview', log, mount), true)
  assert.doesNotMatch(f.logs.join('\n'), /would reclaim|deferred/u)
})

test('retire-ssd preserves a payload replaced during the final mount check', async t => {
  const { f, stores } = await tiers(t)
  const deployed = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const target = join('huggingface', 'models--x0unmaze--gmfss', 'snapshots', revision, 'union', 'feat.pkl')
  const blob = join(stores.scratch, 'files', '4'.repeat(64), 'imported')
  await write(blob, model)
  await write(join(stores.media, target), model)
  const snapshot = join(stores.scratch, target)
  await mkdir(dirname(snapshot), { recursive: true })
  await symlink(blob, snapshot)
  let checks = 0
  const replacement = Buffer.alloc(model.length, 1)
  const mount = async (path: string) => {
    if (path !== stores.media) return undefined
    if (++checks === 3) {
      await write(blob + '.replacement', replacement)
      await rename(blob + '.replacement', blob)
    }
    return 'media'
  }
  assert.equal(await retireSSD(f.root, deployed, 'apply', message => f.logs.push(message), mount), false)
  assert.match(f.logs.join('\n'), /payload changed/u)
  assert((await lstat(blob)).isFile())
  assert.deepEqual(await readFile(blob), replacement)
  assert.deepEqual(await readFile(join(stores.media, target)), model)
})

test('retire-ssd uses the opened media mount even when stacked mount rows are out of order', async t => {
  const { f, stores } = await tiers(t)
  const command = await tierCommand(f, stores.media)
  const accepted = await command(['retire-ssd'], { STACKED_MEDIA: 'correct' })
  assert.equal(accepted.code, 0, accepted.err)
  const rejected = await command(['retire-ssd', '--apply'], { STACKED_MEDIA: 'wrong' })
  assert.notEqual(rejected.code, 0)
  assert.match(rejected.err, /canonical media archive is unavailable/u)
})

test('archive preview selects the effective filesystem from the findmnt automount stack', async t => {
  const { f, stores, scratchMount } = await tiers(t, { mountScratch: true })
  const script = f.sibling('archive.mjs')
  const source = await readFile(new URL('../archive-retired-models.mjs', import.meta.url), 'utf8')
  await writeFile(script, source.replace("'/mnt/scratch/models'", JSON.stringify(stores.scratch))
    .replace("'/mnt/media-models'", JSON.stringify(stores.media)))
  const preload = f.sibling('archive-mount.cjs')
  await writeFile(preload, `
const fs = require('node:fs')
const child = require('node:child_process')
child.execFileSync = (program, args) => {
  if (program === 'git') return JSON.stringify({ entries: Object.fromEntries(
    ['wan2.1-flf2v', 'qwen3.8-27b', 'qwen3.8-27b-uncensored'].map(alias => [alias, { files: [] }])
  ) })
  const mount = args[args.indexOf('--mountpoint') + 1]
  const fd = fs.openSync(mount, 'r')
  try {
    const id = Number(fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/mnt_id:\\s*(\\d+)/)[1])
    const expected = { source: 'fixture:/models', fstype: 'nfs4', fsroot: '/' }
    const filesystems = mount === ${JSON.stringify(scratchMount)} ? [
      { source: 'fixture-scratch-uuid', fstype: 'ext4', fsroot: '/', id },
    ] : [
      { source: 'systemd-1', fstype: 'autofs', id: -1 },
      { ...expected, id, source: process.env.WRONG_MEDIA === '1' ? 'fixture:/wrong' : expected.source },
      { ...expected, id: -2 },
    ]
    return JSON.stringify({ filesystems })
  } finally { fs.closeSync(fd) }
}
require('node:module').syncBuiltinESMExports()
`)
  const run = (wrong: string) => spawnSync(process.execPath, ['--require', preload, script, '--preview'], {
    encoding: 'utf8', env: { ...process.env, MODEL_ROOT: f.root, WRONG_MEDIA: wrong },
  })
  const accepted = run('0')
  assert.equal(accepted.status, 0, accepted.stderr)
  const rejected = run('1')
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /Unexpected mount/u)
})

async function tierCommand(f: Awaited<ReturnType<typeof fixture>>, media: string, config: {
  readonly scratchMount?: string | undefined
  readonly sandboxMounts?: readonly string[]
} = {}) {
  const preload = f.sibling('fixture-mount.cjs')
  // Only the mount identity and optional transfer fault are simulated. The CLI, leases and copies are real.
  await writeFile(preload, `
const fs = require('node:fs/promises')
const child = require('node:child_process')
const { syncBuiltinESMExports } = require('node:module')
const readFile = fs.readFile
async function mountRow(mount, type, source) {
  const handle = await fs.open(mount)
  try {
    const info = await readFile('/proc/self/fdinfo/' + handle.fd, 'utf8')
    const id = info.match(/mnt_id:\\s+(\\d+)/)[1]
    return id + ' 1 0:1 / ' + mount + ' rw - ' + type + ' ' + source + ' rw\\n'
  } finally {
    await handle.close()
  }
}
fs.readFile = async (path, ...options) => {
  const contents = await readFile(path, ...options)
  if (path !== '/proc/self/mountinfo') return contents
  const media = ${JSON.stringify(media)}
  const scratch = ${JSON.stringify(config.scratchMount)}
  const stack = process.env.STACKED_MEDIA
  const effective = await mountRow(media, 'nfs4', stack === 'wrong' ? 'fixture:/wrong' : 'fixture:/models')
  const autofs = '2000000001 1 0:2 / ' + media + ' rw - autofs systemd-1 rw\\n'
  const hidden = '2000000002 1 0:3 / ' + media + ' rw - nfs4 fixture:/models rw\\n'
  const mediaRow = stack === undefined ? effective : autofs + effective + hidden
  const scratchSource = process.env.SCRATCH_DEVICE ?? 'fixture-scratch-uuid'
  const scratchRow = scratch === undefined || scratchSource === 'missing'
    ? '' : await mountRow(scratch, 'ext4', scratchSource)
  const sandboxRows = await Promise.all(${JSON.stringify(config.sandboxMounts ?? [])}.map(async mount => {
    try { return await mountRow(mount, 'ext4', 'fixture-sandbox') }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error }
  }))
  return contents + mediaRow + scratchRow + sandboxRows.join('')
}
const spawn = child.spawn
child.spawn = (program, args, options) => {
  const gate = process.env.RSYNC_GATE
  if (program === 'rsync' && gate !== undefined) {
    return spawn('bash', ['-c', 'while [ ! -e "$0" ]; do sleep 0.02; done; exec rsync "$@"', gate, ...args], options)
  }
  if (program !== 'rsync' || process.env.FAIL_RSYNC !== '1') return spawn(program, args, options)
  return spawn(process.execPath, ['-e', 'console.log("transfer output"); process.exit(23)'], options)
}
syncBuiltinESMExports()
`)
  const executable = process.env['LOCAL_MODELS_TEST_EXECUTABLE']
  const options = executable === undefined ? {} : { executable }
  return async (args: string[], env: Record<string, string> = {}, onStderr?: (output: string) => void, signal?: AbortSignal) =>
    cli(f, args, { NODE_OPTIONS: `--require=${preload}`, ...env },
      { ...options, ...(onStderr === undefined ? {} : { onStderr }), ...(signal === undefined ? {} : { signal }) })
}

async function stageService(f: Awaited<ReturnType<typeof fixture>>, command: Awaited<ReturnType<typeof tierCommand>>, socket: string) {
  const controller = new AbortController()
  let log = ''
  const running = command(['stage-service', '--socket', socket], {}, output => { log = output }, controller.signal).catch(() => undefined)
  const stop = async (): Promise<void> => {
    controller.abort()
    await running
  }
  f.stopFirst(stop)
  await until(() => log.includes('listening'))
  assert.equal((await stat(socket)).mode & 0o777, 0o600)
  return { log: () => log, stop }
}

async function age(path: string, days: number): Promise<number> {
  const old = new Date(Date.now() - days * 86_400_000)
  await utimes(join(dirname(path), 'manifest.json'), old, old)
  return old.getTime()
}

async function sandboxEnvironment(scratch: string, install: string) {
  return {
    LOCAL_MODELS_READ_ONLY: '1',
    LOCAL_MODELS_SANDBOX_INSTALL: await directoryIdentity(install),
    LOCAL_MODELS_SANDBOX_SCRATCH: await directoryIdentity(scratch),
  }
}

async function manualCommand(f: Awaited<ReturnType<typeof fixture>>, media: string, scratchMount?: string) {
  const command = await tierCommand(f, media, { scratchMount })
  return async (alias: string, tier: string, env?: Record<string, string>) =>
    command(['cache', alias, '--tier', tier], env)
}

void test('manual cache rejects an absent or wrong scratch mount without using the underlying directory', async t => {
  const { f, stores, scratchMount } = await tiers(t, { mountScratch: true })
  assert(scratchMount !== undefined)
  const cache = await manualCommand(f, stores.media, scratchMount)
  for (const device of ['missing', 'other-device']) {
    for (const tier of ['scratch', 'install']) {
      const refused = await cache('alpha', tier, { SCRATCH_DEVICE: device, FAIL_RSYNC: '1' })
      assert.equal(refused.code, 2)
      assert.equal(refused.out, '')
      assert(refused.err.includes(`scratch cache is unavailable, check ${scratchMount}`), refused.err)
      assert.doesNotMatch(refused.err, /transfer output/u)
    }
  }
  assert.deepEqual(await readdir(stores.scratch), [])
  assert.deepEqual(await readdir(stores.install), [])
  const installed = await cache('alpha', 'install')
  assert.equal(installed.code, 0, installed.err)
  const backing = await cache('alpha', 'scratch')
  assert.equal(backing.code, 0, backing.err)
  assert.deepEqual(await readFile(join(backing.out.trim(), 'alpha.bin')), model)
  const command = await tierCommand(f, stores.media, { scratchMount })
  const mounts = await command(['sandbox-stores'])
  assert.equal(mounts.code, 0, mounts.err)
  const scratch = join(stores.scratch, 'tier-cache')
  const installRow = `install\t${stores.install}\t${await directoryIdentity(stores.install)}`
  assert.deepEqual(mounts.out.trim().split('\n'), [installRow, `scratch\t${scratch}\t${await directoryIdentity(scratch)}`])
  const wrongDevice = await command(['sandbox-stores'], { SCRATCH_DEVICE: 'other-device' })
  assert.equal(wrongDevice.code, 0, wrongDevice.err)
  assert.equal(wrongDevice.out.trim(), installRow)
  const withoutScratch = { SCRATCH_DEVICE: 'missing', FAIL_RSYNC: '1' }
  const refused = await cache('alpha', 'scratch', withoutScratch)
  assert.equal(refused.code, 2)
  assert.equal(refused.out, '')
  assert.deepEqual(await cache('alpha', 'install', withoutScratch), { code: 0, out: installed.out, err: '' })
  const obsolete = await cache('alpha', 'external')
  assert.equal(obsolete.code, 2)
  assert.match(obsolete.err, /--tier scratch\|install/u)
})

void test('media-only models stream on every load and refuse manual placement on either tier', async t => {
  const { f, stores, load, unmount } = await tiers(t)
  const canonical = await readlink(join(f.root, 'source-by-name', 'streamed'))
  assert.equal(await load('streamed'), canonical)
  assert.equal(await load('streamed'), canonical)
  const cache = await manualCommand(f, stores.media)
  for (const name of ['scratch', 'install'] as const) {
    const result = await cache('streamed', name)
    assert.equal(result.code, 2)
    assert.match(result.err, /loads from media only/u)
    assert.deepEqual(await readdir(stores[name]), [])
  }
  unmount()
  await assert.rejects(load('streamed'), /unavailable/u)
})

void test('manual cache preserves a damaged destination and refuses before transfer', async t => {
  const { f, stores } = await tiers(t)
  const cache = await manualCommand(f, stores.media)
  const installed = await cache('alpha', 'install')
  assert.equal(installed.code, 0, installed.err)
  const directory = dirname(installed.out.trim())
  await rm(join(directory, 'model', 'alpha.bin'))
  const manifest = await readFile(join(directory, 'manifest.json'))
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = await cache('alpha', 'install', { FAIL_RSYNC: '1' })
    assert.equal(refused.code, 2)
    assert.equal(refused.out, '')
    assert(refused.err.includes(`requires inspection at ${directory}`), refused.err)
    assert.doesNotMatch(refused.err, /transfer output/u)
  }
  assert.deepEqual(await readFile(join(directory, 'manifest.json')), manifest)
})

void test('manual install checks for an open victim before populating cold backing', async t => {
  const { f, stores } = await tiers(t, { scratch: 20, install: 10 })
  const cache = await manualCommand(f, stores.media)
  const alpha = await cache('alpha', 'install')
  const beta = await cache('beta', 'scratch')
  assert.equal(alpha.code, 0, alpha.err)
  assert.equal(beta.code, 0, beta.err)
  const active = await open(join(alpha.out.trim(), 'alpha.bin'))
  try {
    const refused = await cache('gamma', 'install', { FAIL_RSYNC: '1' })
    assert.equal(refused.code, 2)
    assert.equal(refused.out, '')
    assert.match(refused.err, /insufficient cache capacity .*protected copies/u)
    assert.doesNotMatch(refused.err, /transfer output/u)
    assert.deepEqual(await readFile(join(beta.out.trim(), 'beta.bin')), model)
  } finally {
    await active.close()
  }
  const retry = await cache('gamma', 'install')
  assert.equal(retry.code, 0, retry.err)
  assert.deepEqual(await readFile(join(retry.out.trim(), 'gamma.bin')), model)
  await assert.rejects(stat(beta.out.trim()), { code: 'ENOENT' })
  const backing = await cache('alpha', 'scratch', { FAIL_RSYNC: '1' })
  assert.equal(backing.code, 0, backing.err)
  assert.deepEqual(await readFile(join(backing.out.trim(), 'alpha.bin')), model)
})

void test('manual cache places complete models on either tier without a load or media writes', async t => {
  const { f, stores } = await tiers(t)
  const cache = await manualCommand(f, stores.media)
  const requests = f.requests.length
  const initialAlias = await readlink(join(f.root, 'by-name', 'bundle'))
  const scratch = await cache('bundle', 'scratch')
  assert.equal(scratch.code, 0, scratch.err)
  const warm = scratch.out.trim()
  assert(warm.startsWith(join(stores.scratch, 'tier-cache')))
  assert.deepEqual(await readFile(join(warm, 'a', 'alpha.bin')), model)
  assert.deepEqual(await readFile(join(warm, 'b', 'beta.bin')), model)
  const install = await cache('beta', 'install')
  assert.equal(install.code, 0, install.err)
  const fast = install.out.trim()
  assert(fast.startsWith(join(stores.install, 'tier-cache')))
  assert.deepEqual(await readFile(join(fast, 'beta.bin')), model)
  const backing = await cache('beta', 'scratch')
  assert.equal(backing.code, 0, backing.err)
  assert.deepEqual(await readFile(join(backing.out.trim(), 'beta.bin')), model)
  assert.equal(await readlink(join(f.root, 'by-name', 'bundle')), initialAlias)
  await assert.rejects(stat(join(f.root, '.state', 'tier-usage.json')), { code: 'ENOENT' })
  await rename(stores.media, f.sibling('offline-media'))
  assert.deepEqual(await cache('beta', 'install', { FAIL_RSYNC: '1' }), { code: 0, out: install.out, err: '' })
  assert.deepEqual(await cache('bundle', 'scratch', { FAIL_RSYNC: '1' }), { code: 0, out: scratch.out, err: '' })
  assert.equal(f.requests.length, requests)
})

void test('manual cache fails clearly and preserves a currently leased copy', async t => {
  const { f, stores, acquire } = await tiers(t, { scratch: 10, install: 1 })
  const cache = await manualCommand(f, stores.media)
  const failed = await cache('alpha', 'scratch', { FAIL_RSYNC: '1' })
  assert.equal(failed.code, 2)
  assert.equal(failed.out, '')
  assert.match(failed.err, /transfer output[\s\S]*rsync exited with status 23/u)
  assert.deepEqual(await readdir(join(stores.scratch, 'tier-cache')), [])
  const restricted = await cache('pinned', 'install')
  assert.equal(restricted.code, 2)
  assert.equal(restricted.out, '')
  assert.match(restricted.err, /restricted to the scratch cache/u)
  const giant = await cache('giant', 'scratch')
  assert.equal(giant.code, 2)
  assert.equal(giant.out, '')
  assert.match(giant.err, /models must be under .*100 bytes/u)
  const selection = await acquire('alpha')
  try {
    const protectedCopy = selection.paths.get('alpha')
    assert(protectedCopy?.startsWith(stores.scratch))
    const refusal = await cache('beta', 'scratch')
    assert.equal(refusal.code, 2)
    assert.equal(refusal.out, '')
    assert.match(refusal.err, /insufficient cache capacity .*protected copies/u)
    assert(protectedCopy !== undefined)
    assert.deepEqual(await readFile(join(protectedCopy, 'alpha.bin')), model)
  } finally {
    for (const lease of selection.leases) await lease.close()
  }
  const replacement = await cache('beta', 'scratch')
  assert.equal(replacement.code, 0, replacement.err)
  assert.deepEqual(await readFile(join(replacement.out.trim(), 'beta.bin')), model)
  await rename(stores.media, f.sibling('offline-media'))
  const unavailable = await cache('alpha', 'scratch')
  assert.equal(unavailable.code, 2)
  assert.equal(unavailable.out, '')
  assert.match(unavailable.err, /Media store .* is unavailable for alpha/u)
})

void test('an explicit install failure retains the scratch backing and returns no fallback path', async t => {
  const { f, stores } = await tiers(t)
  const cache = await manualCommand(f, stores.media)
  const backing = await cache('alpha', 'scratch')
  assert.equal(backing.code, 0, backing.err)
  await rename(stores.media, f.sibling('offline-media'))
  const failed = await cache('alpha', 'install', { FAIL_RSYNC: '1' })
  assert.equal(failed.code, 2)
  assert.equal(failed.out, '')
  assert.match(failed.err, /Cannot cache alpha on install: rsync exited with status 23/u)
  assert.deepEqual(await readdir(join(stores.install, 'tier-cache')), [])
  assert.deepEqual(await readFile(join(backing.out.trim(), 'alpha.bin')), model)
  const retry = await cache('alpha', 'install')
  assert.equal(retry.code, 0, retry.err)
  assert.deepEqual(await readFile(join(retry.out.trim(), 'alpha.bin')), model)
})

for (const aliases of [['alpha', 'beta'], ['beta', 'alpha']]) {
  void test(`one request protects all its models in order ${aliases.join(',')}`, async t => {
    const { f, stores, load, acquireMany } = await tiers(t, { scratch: 10, install: 1 })
    await load('beta')
    const selection = await acquireMany(aliases)
    try {
      const alpha = selection.paths.get('alpha')
      const beta = selection.paths.get('beta')
      assert(alpha?.startsWith(join(f.root, 'views')) === true)
      assert(beta?.startsWith(stores.scratch) === true)
      assert.equal(await readFile(join(beta, 'beta.bin'), 'utf8'), model.toString())
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  })
}

void test('a failing install copy leaves the scratch hit usable, and an unrelated malformed entry no longer blocks promotion', async t => {
  const { f, stores, load } = await tiers(t)
  const scratch = await load('alpha')
  const bin = f.sibling('bin')
  await mkdir(bin)
  await writeFile(join(bin, 'rsync'), `#!${process.execPath}\nprocess.exitCode = 23\n`, { mode: 0o755 })
  const path = process.env['PATH']
  process.env['PATH'] = `${bin}:${path ?? ''}`
  try {
    assert.equal(await load('alpha'), scratch)
  } finally {
    if (path === undefined) delete process.env['PATH']
    else process.env['PATH'] = path
  }
  await write(join(stores.install, 'tier-cache', 'unrelated', 'manifest.json'), '{')
  assert((await load('alpha')).startsWith(join(stores.install, 'tier-cache')))
  assert.deepEqual((await readdir(join(stores.install, 'tier-cache'))).map(name => name.split('-')[0]), ['alpha'])
})

void test('missing cached bytes and a redirected cache directory fall back to media', async t => {
  const { f, load, stores } = await tiers(t)
  const scratch = await load('alpha')
  await rm(join(scratch, 'alpha.bin'))
  const source = await load('alpha')
  assert(source.startsWith(join(f.root, 'views')))
  assert.equal(await readFile(join(source, 'alpha.bin'), 'utf8'), model.toString())
  const outside = f.sibling('elsewhere')
  await mkdir(outside)
  const cache = join(stores.scratch, 'tier-cache')
  await rm(cache, { recursive: true })
  await symlink(outside, cache)
  assert((await load('beta')).startsWith(join(f.root, 'views')))
  assert.deepEqual(await readdir(outside), [])
})

void test('interrupted copies, evictions and entries without a valid manifest are removed before a placement', async t => {
  const { f, stores, load } = await tiers(t, { scratch: model.length * 2, install: 1 })
  const warm = await load('alpha')
  const cache = join(stores.scratch, 'tier-cache')
  await rename(dirname(warm), join(cache, '.discard-interrupted'))
  await write(join(cache, '.stage-interrupted', 'model', 'partial.bin'), model)
  const beta = (await readlink(join(f.root, 'source-by-name', 'beta'))).split('/').at(-1) ?? ''
  // A stub at the very name beta's copy needs, and one whose manifest doesn't parse.
  await write(join(cache, `beta-${beta}`, 'model', 'beta.bin'), model.subarray(0, 2))
  await write(join(cache, 'gamma-stub', 'manifest.json'), '{not json')
  const value = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const before = await tierReport(f.root, value)
  assert.deepEqual(before.find(report => report.tier === 'scratch')?.leftovers.length, 4)
  assert((await load('beta')).startsWith(cache))
  assert.deepEqual(await readdir(cache), [`beta-${beta}`])
  assert.deepEqual((await readdir(join(cache, `beta-${beta}`))).sort(), ['manifest.json', 'model'])
})

void test('entries without a valid manifest stay while a running job leases or holds them open', async t => {
  const { f, stores, load } = await tiers(t)
  const alpha = await load('alpha')
  const beta = await load('beta')
  const value = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const identifyMount = async (path: string) => path === stores.media ? String((await stat(path)).ino) : undefined
  const leased = await leaseCachedModels(f.root, value, { aliases: ['alpha'] }, identifyMount)
  const reader = await open(join(beta, 'beta.bin'))
  try {
    // A manifest damaged in place keeps the leased inode; a missing one leaves only the open file.
    await writeFile(join(dirname(alpha), 'manifest.json'), 'invalid')
    await rm(join(dirname(beta), 'manifest.json'))
    await tidyTiers(f.root, value, identifyMount)
    assert.equal((await stat(alpha).catch(() => undefined))?.isDirectory(), true, 'leased entry was removed')
    assert.equal((await stat(beta).catch(() => undefined))?.isDirectory(), true, 'open entry was removed')
  } finally {
    await reader.close()
    for (const lease of leased.leases) await lease.close()
  }
  await tidyTiers(f.root, value, identifyMount)
  assert.deepEqual(await readdir(join(stores.scratch, 'tier-cache')), [])
})

void test('read-only discovery finds a warm alias with a broken mutable alias and leaves state untouched', async t => {
  const { f, load } = await tiers(t)
  const scratch = await load('alpha')
  const alias = join(f.root, 'by-name', 'alpha')
  await rm(alias)
  await symlink(f.sibling('unavailable'), alias)
  const usage = join(f.root, '.state', 'tier-usage.json')
  const previous = await readFile(usage, 'utf8')
  const found = await cli(f, ['probe', 'alpha'])
  assert.equal(found.code, 0, found.err)
  assert.equal(found.out.trim(), scratch)
  assert.equal(await readFile(usage, 'utf8'), previous)
  assert.equal(await readlink(alias), f.sibling('unavailable'))
})

void test('first load fills scratch, reuse promotes, and the cached CLI works with media offline', async t => {
  const { f, stores, load, unmount } = await tiers(t)
  assert((await load('alpha')).startsWith(stores.scratch))
  unmount()
  assert((await load('alpha')).startsWith(stores.install))
  assert((await readlink(join(f.root, 'by-name', 'alpha'))).startsWith(stores.install))
  const result = await cli(f, ['run', 'alpha', '--', process.execPath, '-e',
    'process.stdout.write(require("node:fs").readFileSync(process.env.MODEL_LOAD_ROOT + "/alpha/alpha.bin"))'])
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, model.toString())
  const usage = await readFile(join(f.root, '.state', 'tier-usage.json'), 'utf8')
  const failed = await cli(f, ['run', 'giant', '--', process.execPath, '-e', 'process.stdout.write("unexpected")'])
  assert.equal(failed.code, 2)
  assert.match(failed.err, /Media store .* is unavailable for giant/u)
  assert.equal(failed.out, '')
  assert.equal(await readFile(join(f.root, '.state', 'tier-usage.json'), 'utf8'), usage)
})

void test('sandbox launches prefer complete current install, scratch, then media copies', async t => {
  const { f, stores, load } = await tiers(t)
  const alphaScratch = await load('alpha')
  const alphaInstall = await load('alpha')
  const betaScratch = await load('beta')
  const scratch = join(stores.scratch, 'tier-cache')
  const command = await tierCommand(f, stores.media, { sandboxMounts: [scratch, stores.install] })
  const readOnly = await sandboxEnvironment(scratch, stores.install)
  const alphaView = await readlink(join(f.root, 'source-by-name', 'alpha'))
  const mediaView = await readlink(join(f.root, 'source-by-name', 'streamed'))
  // Even if a complete copy exists for a media-only entry, its policy wins.
  const mediaCopy = join(scratch, `streamed-${mediaView.split('/').at(-1) ?? ''}`)
  await write(join(mediaCopy, 'model', 'streamed.bin'), model)
  await write(join(mediaCopy, 'manifest.json'), JSON.stringify({
    alias: 'streamed', key: mediaView.split('/').at(-1), bytes: model.length, pinned: false,
  }))
  const usageFile = join(f.root, '.state', 'tier-usage.json')
  const usage = await readFile(usageFile, 'utf8')
  const run = await command(['run', 'alpha', 'beta', 'streamed', '--', 'bash', '-c',
    'for name in alpha beta streamed; do readlink -f "$MODEL_LOAD_ROOT/$name"; done'], readOnly)
  assert.equal(run.code, 0, run.err)
  assert.deepEqual(run.out.trim().split('\n'), [alphaInstall, betaScratch, mediaView])
  assert.equal(await readFile(usageFile, 'utf8'), usage)
  const evicting = await tryLockExisting(join(dirname(alphaInstall), 'manifest.json'), 'try-exclusive')
  assert(evicting !== undefined)
  try {
    const fallback = await command(['probe', 'alpha'], readOnly)
    assert.deepEqual(fallback, { code: 0, out: `${alphaScratch}\n`, err: '' })
  } finally {
    await evicting.close()
  }

  await rm(join(alphaInstall, 'alpha.bin'))
  const fallback = await command(['probe', 'alpha'], readOnly)
  assert.deepEqual(fallback, { code: 0, out: `${alphaScratch}\n`, err: '' })
  await rm(join(alphaScratch, 'alpha.bin'))
  const fromMedia = await command(['probe', 'alpha'], readOnly)
  assert.deepEqual(fromMedia, { code: 0, out: `${alphaView}\n`, err: '' })
})

void test('sandbox skips a replaced or missing scratch bind even when a complete copy exists on the replacement', async t => {
  const { f, stores, load } = await tiers(t)
  const cached = await load('alpha')
  const scratch = join(stores.scratch, 'tier-cache')
  const env = await sandboxEnvironment(scratch, stores.install)
  const command = await tierCommand(f, stores.media, { sandboxMounts: [scratch] })
  const media = await readlink(join(f.root, 'source-by-name', 'alpha'))
  const original = f.sibling('original-cache')
  await rename(scratch, original)
  const missing = await command(['probe', 'alpha'], env)
  assert.deepEqual(missing, { code: 0, out: `${media}\n`, err: '' })
  await mkdir(scratch)
  const copyName = dirname(cached).split('/').at(-1) ?? ''
  await rename(join(original, copyName), join(scratch, copyName))
  assert.notEqual(await directoryIdentity(scratch), env.LOCAL_MODELS_SANDBOX_SCRATCH)
  assert.deepEqual(await readFile(join(cached, 'alpha.bin')), model)
  const replacement = await command(['probe', 'alpha'], env)
  assert.deepEqual(replacement, { code: 0, out: `${media}\n`, err: '' })
})

void test('a running sandbox reads new canonical aliases and revisions while its command keeps the old cache lease', async t => {
  const { f, stores, load, publish } = await tiers(t)
  const warm = await load('alpha')
  const scratch = join(stores.scratch, 'tier-cache')
  const command = await tierCommand(f, stores.media, { sandboxMounts: [scratch] })
  const env = await sandboxEnvironment(scratch, stores.install)
  // The launcher binds the whole live source-by-name directory at by-name.
  const byName = f.sibling('sandbox-by-name')
  await symlink(join(f.root, 'source-by-name'), byName)
  const proceed = f.sibling('continue')
  const ready = Promise.withResolvers<true>()
  const running = command(['run', 'alpha', '--', 'bash', '-ec', `
    printf 'leased\\n' >&2
    for _ in {1..400}; do [[ -e $1 ]] && break; sleep 0.05; done
    test -e "$1"
    readlink -f "$MODEL_LOAD_ROOT/alpha"
    cat "$2/alpha/revised.bin" "$2/new-model/new-model.bin"
  `, 'check', proceed, byName], env, output => {
    if (output.includes('leased\n')) ready.resolve(true)
  })
  try {
    await Promise.race([ready.promise, running.then(result => assert.fail(result.err || 'Sandbox command exited early'))])
    assert.equal(await tryLockExisting(join(dirname(warm), 'manifest.json'), 'try-exclusive'), undefined)
    assert.equal(await publish({ alpha: sample('revised'), 'new-model': sample('new-model') }), true)
  } finally {
    await write(proceed, '')
  }
  const result = await running
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, `${warm}\n${model.toString()}${model.toString()}`)
  const idle = await tryLockExisting(join(dirname(warm), 'manifest.json'), 'try-exclusive')
  assert(idle !== undefined)
  await idle.close()
})

void test('sandbox copy leases prevent eviction until they close', async t => {
  const { f, stores, load } = await tiers(t, { install: 10, scratch: 20 })
  const scratch = join(stores.scratch, 'tier-cache')
  assert((await load('alpha')).startsWith(scratch))
  const alphaInstall = await load('alpha')
  assert(alphaInstall.startsWith(stores.install))
  const catalogValue: unknown = JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8'))
  const identifyMount = async (path: string): Promise<string | undefined> =>
    [stores.media, stores.install, scratch].includes(path) ? `${await directoryIdentity(path)}:1` : undefined
  const disks = { install: await directoryIdentity(stores.install), scratch: await directoryIdentity(scratch) }
  const sandboxCatalog = catalogSchema.parse(catalogValue)
  const leased = await sandboxModels(f.root, sandboxCatalog, { aliases: ['alpha'] }, { identifyMount, stores: disks })
  try {
    assert.equal(leased.paths.get('alpha'), alphaInstall)
    const betaScratch = await load('beta')
    assert(betaScratch.startsWith(scratch))
    assert.equal(await load('beta'), betaScratch)
    assert.equal(await readFile(join(alphaInstall, 'alpha.bin'), 'utf8'), model.toString())
    const scratchLease = await sandboxModels(f.root, sandboxCatalog, { aliases: ['beta'] }, { identifyMount, stores: disks })
    try {
      assert.equal(scratchLease.paths.get('beta'), betaScratch)
      assert((await load('gamma')).startsWith(join(f.root, 'views')))
      assert.equal(await readFile(join(betaScratch, 'beta.bin'), 'utf8'), model.toString())
    } finally {
      for (const handle of scratchLease.leases) await handle.close()
    }
  } finally {
    for (const handle of leased.leases) await handle.close()
  }
  assert((await load('beta')).startsWith(stores.install))
  await assert.rejects(readFile(join(alphaInstall, 'alpha.bin')), { code: 'ENOENT' })
})

void test('scratch evicts a colder copy only after its lease ends and preserves pins', async t => {
  const { f, stores, acquire, load } = await tiers(t, { scratch: 20 })
  assert((await load('pinned')).startsWith(stores.scratch))
  const leased = await acquire('alpha')
  try {
    assert((await load('beta')).startsWith(join(f.root, 'views')))
    assert((await load('pinned')).startsWith(stores.scratch))
  } finally {
    for (const lease of leased.leases) await lease.close()
  }
  assert((await load('beta')).startsWith(stores.scratch))
  assert((await readlink(join(f.root, 'by-name', 'alpha'))).startsWith(join(f.root, 'views')))
  assert.equal((await readdir(join(stores.scratch, 'tier-cache'))).length, 2)
})

void test('install pressure demotes to a complete scratch copy', async t => {
  const { f, stores, load } = await tiers(t, { install: 10 })
  await load('alpha')
  assert((await load('alpha')).startsWith(stores.install))
  await load('beta')
  await load('beta')
  assert((await load('beta')).startsWith(stores.install))
  const alpha = await readlink(join(f.root, 'by-name', 'alpha'))
  assert(alpha.startsWith(stores.scratch))
  assert.equal(await readFile(join(alpha, 'alpha.bin'), 'utf8'), model.toString())
})

void test('strict size limits, disk headroom and legacy install data count toward admission', async t => {
  const { f, stores, load } = await tiers(t, { install: 100 })
  await write(join(stores.install, 'huggingface', 'legacy'), model)
  assert((await load('giant')).startsWith(join(f.root, 'views')))
  assert((await load('alpha')).startsWith(stores.scratch))
  assert((await load('alpha')).startsWith(stores.scratch))
  await rm(join(stores.install, 'huggingface'), { recursive: true })
  assert((await load('alpha')).startsWith(stores.install))
})

void test('a media mount lost during staging preserves the previous cached copy', async t => {
  const { f, stores, load, unmountAfter } = await tiers(t, { scratch: 10 })
  const previous = await load('alpha')
  unmountAfter(3)
  await assert.rejects(load('beta'), /Media store .* is unavailable for beta/u)
  assert.equal(await readFile(join(previous, 'alpha.bin'), 'utf8'), model.toString())
  assert.equal(await readlink(join(f.root, 'by-name', 'alpha')), previous)
  assert.equal((await readdir(join(stores.scratch, 'tier-cache'))).length, 1)
})

void test('an open file also protects an existing cache copy', async t => {
  const { f, stores, load } = await tiers(t, { scratch: 10 })
  const previous = await load('alpha')
  const fd = await open(join(previous, 'alpha.bin'))
  try {
    assert((await load('beta')).startsWith(join(f.root, 'views')))
  } finally {
    await fd.close()
  }
  assert((await load('beta')).startsWith(stores.scratch))
})

void test('a Basalt pack of a media-only checkpoint is cached on scratch, unlike a Strata pack of it', async t => {
  const { stores, acquireGenerated } = await tiers(t)
  const pack = join(stores.media, 'generated', 'basalt', 'streamed', 'a'.repeat(64))
  await write(join(pack, 'model.basalt'), model)
  const selected = await acquireGenerated(pack)
  try {
    assert(selected.paths.get('basalt-pack-streamed')?.startsWith(stores.scratch) === true)
  } finally {
    for (const lease of selected.leases) await lease.close()
  }
  const strata = join(stores.media, 'generated', 'strata', 'streamed', 'a'.repeat(64))
  await write(join(strata, 'experts.bin'), model)
  await assert.rejects(acquireGenerated(strata), /Expected a versioned Strata or Basalt pack/u)
})

void test('generated packs are cached on scratch and launch offline from the scratch copy', async t => {
  const { f, stores, acquireGenerated, unmount } = await tiers(t)
  const pack = join(stores.media, 'generated', 'strata', 'pinned', 'a'.repeat(64))
  await write(join(pack, 'experts.bin'), model)
  const selected = await acquireGenerated(pack)
  try {
    assert(selected.paths.get('strata-pack-pinned')?.startsWith(stores.scratch) === true)
  } finally {
    for (const lease of selected.leases) await lease.close()
  }
  unmount()
  const result = await cli(f, ['run', '--generated', pack, '--', process.execPath, '-e',
    'process.stdout.write(require("node:fs").readFileSync(process.env.MODEL_GENERATED_PATH + "/experts.bin"))'])
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, model.toString())
})

void test('sandbox loads ask the host stage service to copy and count the model, and fill scratch', async t => {
  const { f, stores } = await tiers(t)
  const scratch = join(stores.scratch, 'tier-cache')
  await mkdir(scratch, { recursive: true })
  const command = await tierCommand(f, stores.media, { sandboxMounts: [scratch, stores.install] })
  const readOnly = { ...await sandboxEnvironment(scratch, stores.install), LOCAL_MODELS_STAGE_WAIT: '0' }
  const view = await readlink(join(f.root, 'source-by-name', 'alpha'))
  const usagePath = join(f.root, '.state', 'tier-usage.json')
  const usage = async () => usageSchema.parse(JSON.parse(await readFile(usagePath, 'utf8').catch(() => '{}')))

  const unreachable = await command(['run', 'alpha', '--', 'true'], readOnly)
  assert.equal(unreachable.code, 0, unreachable.err)
  assert.match(unreachable.err, /the host stage service didn't take the request/u)
  assert.equal((await command(['stage', 'beta'], readOnly)).code, 1)
  assert.equal((await command(['stage-service'], readOnly)).code, 2)

  // Nothing beside the socket is the service's to touch, whatever a client leaves there.
  const socketDirectory = dirname(f.sibling('stage.sock'))
  const victim = f.sibling('victim')
  await writeFile(victim, 'keep')
  await symlink(victim, join(socketDirectory, 'trap.json'))
  const controller = new AbortController()
  let serviceLog = ''
  const service = command(['stage-service', '--socket', f.sibling('stage.sock')], {}, output => { serviceLog = output },
    controller.signal).catch(() => undefined)
  f.stopFirst(async () => {
    controller.abort()
    await service
  })
  await until(() => serviceLog.includes('listening'))

  const first = await command(['run', 'alpha', '--', 'true'], readOnly)
  assert.equal(first.code, 0, first.err)
  await until(() => serviceLog.includes('alpha ready at'))
  // This sandbox shares the host's PID namespace, so its loads count as the host's.
  const once = async () => Math.round((await usage())['alpha']?.score ?? 0) === 1
  await until(once)
  // Within the cooldown, the same sandbox's loads don't count again.
  for (let index = 0; index < 3; index += 1) assert.equal((await command(['run', 'alpha', '--', 'true'], readOnly)).code, 0)
  const queued = await command(['stage', 'beta', 'unknown-model'], readOnly)
  assert.equal(queued.code, 0, queued.err)
  assert.match(queued.err, /not staging unknown-model: not in the catalog/u)
  await until(() => serviceLog.includes('beta ready at'))
  await until(async () => serviceLog.includes('load request') && await once())
  assert.deepEqual(Object.keys(await usage()), ['alpha'])
  const copies = (await readdir(scratch)).sort()
  assert.deepEqual(copies.map(name => name.split('-')[0]), ['alpha', 'beta'])
  for (const copy of copies) assert.deepEqual((await readdir(join(scratch, copy))).sort(), ['manifest.json', 'model'])
  const second = await command(['run', 'alpha', '--', 'bash', '-c', 'readlink -f "$MODEL_LOAD_ROOT/alpha"'], readOnly)
  assert.equal(second.code, 0, second.err)
  assert(second.out.trim().startsWith(scratch), second.out)
  assert.notEqual(second.out.trim(), view)
  assert.equal(await readFile(victim, 'utf8'), 'keep')
})

void test('copies staged for queued jobs stay while held, and a real load evicts by use once the holds end', async t => {
  const { f, stores } = await tiers(t, { scratch: 20 })
  const scratch = join(stores.scratch, 'tier-cache')
  const command = await tierCommand(f, stores.media)
  const controller = new AbortController()
  let serviceLog = ''
  const service = command(['stage-service', '--socket', f.sibling('stage.sock')], {}, output => { serviceLog = output },
    controller.signal).catch(() => undefined)
  f.stopFirst(async () => {
    controller.abort()
    await service
  })
  await until(() => serviceLog.includes('listening'))
  for (const alias of ['alpha', 'beta']) {
    assert.equal((await command(['stage', alias])).code, 0)
    await until(() => serviceLog.includes(`${alias} ready at`))
  }
  assert.equal((await command(['stage', 'gamma'])).code, 0)
  await until(() => serviceLog.includes('Cannot cache gamma on scratch'))
  assert.deepEqual((await readdir(scratch)).map(name => name.split('-')[0] ?? '').sort((a, b) => a.localeCompare(b)), ['alpha', 'beta'])
  const where = async () => {
    const loaded = await command(['run', 'gamma', '--', 'bash', '-c', 'readlink -f "$MODEL_LOAD_ROOT/gamma"'])
    assert.equal(loaded.code, 0, loaded.err)
    return loaded.out.trim()
  }
  assert((await where()).startsWith(join(f.root, 'views')))
  const holdsPath = join(f.root, '.state', 'stage-holds.json')
  const holds = z.record(z.string(), z.number()).parse(JSON.parse(await readFile(holdsPath, 'utf8')))
  assert.deepEqual(Object.keys(holds).sort((a, b) => a.localeCompare(b)), ['alpha', 'beta', 'gamma'])
  await writeFile(holdsPath, JSON.stringify({ alpha: 1, beta: 1, gamma: 1 }))
  assert((await where()).startsWith(scratch))
})

void test('install promotions stop at a daily budget however high scores climb', async t => {
  const { f, stores, load } = await tiers(t)
  const command = await tierCommand(f, stores.media)
  const install = join(stores.install, 'tier-cache')
  assert((await load('alpha')).startsWith(join(stores.scratch, 'tier-cache')))
  const usagePath = join(f.root, '.state', 'tier-usage.json')
  await writeFile(usagePath, JSON.stringify({ alpha: { score: 50, lastLoad: Date.now() } }))
  // The install tier here takes models under 50 bytes, its daily budget; 45 are already spent today.
  const promotionsPath = join(f.root, '.state', 'promotions.json')
  await writeFile(promotionsPath, JSON.stringify([{ at: Date.now() - 3_600_000, bytes: 45 }]))
  const waiting = await command(['rebalance'])
  assert.equal(waiting.code, 0, waiting.err)
  assert.match(waiting.err, /alpha waits for install promotion/u)
  assert.equal(await stat(install).catch(() => undefined), undefined)
  await writeFile(promotionsPath, JSON.stringify([{ at: Date.now() - 25 * 3_600_000, bytes: 45 }]))
  const promoted = await command(['rebalance'])
  assert.match(promoted.err, /promoted alpha to install/u)
  assert.deepEqual(z.array(z.object({ bytes: z.number() })).parse(JSON.parse(await readFile(promotionsPath, 'utf8'))).map(entry => entry.bytes),
    [model.length])
})

void test('a composed view is copied whole and charged its full size, including the views it links', async t => {
  const { f, stores, publish } = await tiers(t)
  assert.equal(await publish({ mixed: sample('mixed', { dependencies: ['alpha'], views: { a: 'alpha' } }) }), true)
  const scratch = join(stores.scratch, 'tier-cache')
  const command = await tierCommand(f, stores.media)
  const service = await stageService(f, command, f.sibling('stage.sock'))
  const limitsPath = join(f.sibling('state'), 'stage-limits.json')
  const charged = async () => {
    const limits = z.object({ copies: z.record(z.string(), z.array(z.object({ bytes: z.number() }))) })
      .parse(JSON.parse(await readFile(limitsPath, 'utf8')))
    return Object.values(limits.copies).map(charges => charges.map(charge => charge.bytes))
  }
  for (const [alias, files] of [['bundle', ['a/alpha.bin', 'b/beta.bin']], ['mixed', ['a/alpha.bin', 'mixed.bin']]] as const) {
    const staged = await command(['stage', alias])
    assert.equal(staged.code, 0, staged.err)
    await until(() => service.log().includes(`${alias} ready at`))
    const copy = (await readdir(scratch)).find(name => name.startsWith(`${alias}-`)) ?? ''
    const manifest = z.object({ inventory: z.record(z.string(), z.number()) })
      .parse(JSON.parse(await readFile(join(scratch, copy, 'manifest.json'), 'utf8')))
    assert.deepEqual(Object.keys(manifest.inventory).sort(), files)
  }
  assert.deepEqual(await charged(), [[2 * model.length, 2 * model.length], [2 * model.length, 2 * model.length]])
  assert.equal((await stat(f.sibling('state'))).mode & 0o777, 0o700)
  assert.equal((await stat(limitsPath)).mode & 0o777, 0o600)
})

void test('a queued job\'s hold keeps its cached model through the hourly rebalance', async t => {
  const { f, stores, load } = await tiers(t)
  const scratch = join(stores.scratch, 'tier-cache')
  const usagePath = join(f.root, '.state', 'tier-usage.json')
  const usage = usageSchema.parse(JSON.parse(await readFile(usagePath, 'utf8').catch(() => '{}')))
  for (const alias of ['alpha', 'beta']) usage[alias] = { score: 1, lastLoad: await age(await load(alias), 40) }
  await writeFile(usagePath, JSON.stringify(usage))
  const command = await tierCommand(f, stores.media)
  const service = await stageService(f, command, f.sibling('stage.sock'))
  const queued = await command(['stage', 'alpha'])
  assert.equal(queued.code, 0, queued.err)
  // The service exits when idle; the hold must outlive it.
  await service.stop()
  const rebalanced = await command(['rebalance', '--idle-days', '30'])
  assert.equal(rebalanced.code, 0, rebalanced.err)
  assert.match(rebalanced.err, /evicted beta from scratch/u)
  assert.deepEqual((await readdir(scratch)).map(name => name.split('-')[0]), ['alpha'])
})

void test('a hold accepted while a copy runs keeps its model from being that copy\'s eviction victim', async t => {
  const { f, stores, load } = await tiers(t, { scratch: 2 * model.length })
  const scratch = join(stores.scratch, 'tier-cache')
  const usagePath = join(f.root, '.state', 'tier-usage.json')
  await load('alpha')
  await load('beta')
  const usage = usageSchema.parse(JSON.parse(await readFile(usagePath, 'utf8')))
  usage['alpha'] = { score: 0.1, lastLoad: Date.now() - 40 * 86_400_000 }
  await writeFile(usagePath, JSON.stringify(usage))
  const command = await tierCommand(f, stores.media)
  const service = await stageService(f, command, f.sibling('stage.sock'))
  const gate = f.sibling('rsync-gate')
  let progress = ''
  const caching = command(['cache', 'gamma', '--tier', 'scratch'], { RSYNC_GATE: gate }, output => { progress = output })
  await until(() => progress.includes('caching gamma on scratch'))
  const queued = await command(['stage', 'alpha'])
  assert.equal(queued.code, 0, queued.err)
  assert.match(service.log(), /queued request from the host: alpha accepted/u)
  await writeFile(gate, '')
  const cached = await caching
  assert.equal(cached.code, 2, cached.err)
  assert.match(cached.err, /held for a queued job/u)
  assert.deepEqual((await readdir(scratch)).map(name => name.split('-')[0] ?? '').sort((a, b) => a.localeCompare(b)), ['alpha', 'beta'])
})

void test('rebalancing promotes well-used models to install, demotes colder ones and reports why', async t => {
  const { f, stores, load } = await tiers(t, { install: 10 })
  const command = await tierCommand(f, stores.media)
  const scratch = join(stores.scratch, 'tier-cache')
  const install = join(stores.install, 'tier-cache')
  const usagePath = join(f.root, '.state', 'tier-usage.json')
  const scores = async (values: Record<string, number>) => {
    const usage = usageSchema.parse(JSON.parse(await readFile(usagePath, 'utf8')))
    for (const [alias, score] of Object.entries(values)) usage[alias] = { score, lastLoad: Date.now() }
    await writeFile(usagePath, JSON.stringify(usage))
  }
  assert((await load('alpha')).startsWith(scratch))
  assert((await load('beta')).startsWith(scratch))
  await scores({ alpha: 3, beta: 1 })
  const status = await command(['status', '--idle-days', '30'])
  assert.match(status.out, /scratch SSD .*: .* in 2 copies/u)
  assert.match(status.out, /alpha .*score 3\.0, last loaded .*; promotes to install at the next rebalance; evicted if unused for/u)
  const first = await command(['rebalance', '--idle-days', '30'])
  assert.equal(first.code, 0, first.err)
  assert.match(first.err, /promoted alpha to install/u)
  assert.deepEqual((await readdir(install)).map(name => name.split('-')[0]), ['alpha'])

  // Install holds one copy here, so beta's promotion demotes alpha to its scratch backing copy.
  await scores({ alpha: 2, beta: 6 })
  const second = await command(['rebalance'])
  assert.equal(second.code, 0, second.err)
  assert.match(second.err, /promoted beta to install/u)
  assert.deepEqual((await readdir(install)).map(name => name.split('-')[0]), ['beta'])
  assert.deepEqual((await readdir(scratch)).map(name => name.split('-')[0] ?? '').sort((a, b) => a.localeCompare(b)), ['alpha', 'beta'])
  assert((await readlink(join(f.root, 'by-name', 'alpha'))).startsWith(scratch))
  const after = await command(['status'])
  assert.match(after.out, /install SSD .*\n {2}beta /u)
  assert.match(after.out, /beta .*backs the install copy/u)
})

void test('a sandbox load waits for an in-flight copy instead of reading media alongside it', async t => {
  const { f, stores } = await tiers(t)
  const scratch = join(stores.scratch, 'tier-cache')
  await mkdir(scratch, { recursive: true })
  const command = await tierCommand(f, stores.media, { sandboxMounts: [scratch, stores.install] })
  const readOnly = { ...await sandboxEnvironment(scratch, stores.install), LOCAL_MODELS_LOAD_PROGRESS_SECONDS: '1' }
  const key = (await readlink(join(f.root, 'source-by-name', 'alpha'))).split('/').at(-1) ?? ''
  const stage = join(scratch, '.stage-fixture')
  await write(join(stage, 'model', 'alpha.bin'), model.subarray(0, 4))
  await write(join(stage, 'staging.json'), JSON.stringify({ alias: 'alpha', key, bytes: model.length, started: Date.now() }))
  let seen = ''
  const running = command(['run', 'alpha', '--', 'bash', '-c', 'readlink -f "$MODEL_LOAD_ROOT/alpha"'], readOnly,
    output => { seen = output })
  await until(() => seen.includes('waiting for alpha'))
  await write(join(stage, 'model', 'alpha.bin'), model)
  await write(join(stage, 'manifest.json'), JSON.stringify({
    alias: 'alpha', key, bytes: model.length, pinned: false, inventory: { 'alpha.bin': model.length },
  }))
  await rename(stage, join(scratch, `alpha-${key}`))
  await rm(join(scratch, `alpha-${key}`, 'staging.json'))
  const result = await running
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out.trim(), join(scratch, `alpha-${key}`, 'model'))
  assert.match(result.err, /copying alpha ended after/u)
})

void test('a host load during a long copy leases existing copies instead of waiting for the tier lock', async t => {
  const { f, stores, load } = await tiers(t)
  const alpha = await load('alpha')
  assert(alpha.startsWith(stores.scratch))
  const command = await tierCommand(f, stores.media)
  const busy = await lockFile(tierLock(f.root), 'exclusive')
  assert(busy !== undefined)
  try {
    const result = await command(['run', 'alpha', 'gamma', '--', 'bash', '-c',
      'for name in alpha gamma; do readlink -f "$MODEL_LOAD_ROOT/$name"; done'])
    assert.equal(result.code, 0, result.err)
    const [alphaPath, gammaPath] = result.out.trim().split('\n')
    assert.equal(alphaPath, alpha)
    assert(gammaPath?.startsWith(join(f.root, 'views')), gammaPath)
    assert.match(result.err, /the model cache is busy/u)
  } finally {
    await busy.close()
  }
  const value = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const leased = await leaseCachedModels(f.root, value, { aliases: ['alpha'] })
  try {
    assert.equal(leased.paths.get('alpha'), alpha)
    assert.equal(leased.leases.length, 1)
  } finally {
    for (const lease of leased.leases) await lease.close()
  }
})

void test('idle copies are evicted while pinned, leased and recently used copies stay', async t => {
  const { f, stores, load } = await tiers(t, { scratch: 100 })
  const scratch = join(stores.scratch, 'tier-cache')
  for (const alias of ['alpha', 'beta', 'gamma', 'pinned']) assert((await load(alias)).startsWith(scratch))
  const value = catalogSchema.parse(JSON.parse(await readFile(join(f.root, 'catalog.json'), 'utf8')))
  const now = Date.now()
  const old = new Date(now - 40 * 86_400_000)
  for (const name of await readdir(scratch)) await utimes(join(scratch, name, 'manifest.json'), old, old)
  const usagePath = join(f.root, '.state', 'tier-usage.json')
  const usage = usageSchema.parse(JSON.parse(await readFile(usagePath, 'utf8')))
  for (const alias of ['alpha', 'beta', 'pinned']) usage[alias] = { score: 1, lastLoad: old.getTime() }
  await writeFile(usagePath, JSON.stringify(usage))
  const identifyMount = async (path: string): Promise<string | undefined> =>
    path === stores.media ? String((await stat(path)).ino) : undefined
  const leased = await leaseCachedModels(f.root, value, { aliases: ['beta'] }, identifyMount)
  const logs: string[] = []
  try {
    const evicted = await evictIdle(f.root, value, 30, { now, identifyMount, log: message => { logs.push(message) } })
    assert.deepEqual(evicted.map(name => name.split('-')[0]), ['scratch/alpha'])
  } finally {
    for (const lease of leased.leases) await lease.close()
  }
  assert.match(logs.join('\n'), /evicted alpha from scratch after 40 idle days/u)
  assert.deepEqual((await readdir(scratch)).map(name => name.split('-')[0] ?? '').sort((a, b) => a.localeCompare(b)), ['beta', 'gamma', 'pinned'])
  assert.equal(await readlink(join(f.root, 'by-name', 'alpha')), await readlink(join(f.root, 'source-by-name', 'alpha')))
  const later = await evictIdle(f.root, value, 30, { now, identifyMount })
  assert.deepEqual(later.map(name => name.split('-')[0]), ['scratch/beta'])
})
