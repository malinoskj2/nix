import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function value(key: string): string {
  const setting = process.env[key]
  assert(setting !== undefined && setting.length > 0, `Missing rendered activation fixture ${key}`)
  return setting
}

function object(input: unknown): Record<string, unknown> {
  assert(input !== null && typeof input === 'object' && !Array.isArray(input))
  return { ...input }
}

function readObject(path: string): Record<string, unknown> {
  return object(JSON.parse(readFileSync(path, 'utf8')))
}

const activation = readFileSync(value('ACTIVATION'), 'utf8')
const service = readObject(value('SERVICE'))
const path = readObject(value('PATH_UNIT'))
const autoSync = value('AUTO_SYNC') === 'yes'
for (const unit of [service, path]) {
  const install = unit['Install']
  if (install !== undefined) assert.equal(object(install)['WantedBy'], undefined)
  assert.equal(object(unit['Unit'])['X-SwitchMethod'], 'keep-old')
}
const settings = object(service['Service'])
assert.equal(settings['Type'], 'oneshot')
assert.notEqual(settings['RemainAfterExit'], true)
assert.equal(settings['Restart'], undefined)
assert.equal(settings['RestartForceExitStatus'], 75)
assert.equal(settings['SetCredential'], 'hf-token:unconfigured')

const home = mkdtempSync(join(tmpdir(), 'local-models-activation-'))
try {
  const root = join(home, '.local/share/models')
  const log = join(home, 'systemctl.log')
  const spy = join(home, 'systemctl')
  const bash = value('TEST_BASH')
  writeFileSync(spy, `#!${bash}\nprintf "%s\\n" "$*" >> "$SPY_LOG"\n`, { mode: 0o755 })
  const store = join(home, 'install-store')
  const scratch = join(home, 'unmounted-scratch', 'models')
  const script = `set -eu\nrun() { if [ -z "\${DRY_RUN_CMD:-}" ]; then "$@"; fi; }\n${activation
    .replaceAll(value('INSTALL_STORE'), store)
    .replaceAll(value('MODEL_ROOT'), root)
    .replaceAll('/mnt/scratch/models', scratch)
    .replaceAll(value('SYSTEMCTL'), spy)}`
  const env = { PATH: process.env['PATH'], HOME: home, SPY_LOG: log }
  execFileSync(bash, ['-c', script], { env: { ...env, DRY_RUN_CMD: 'echo' } })
  assert(!existsSync(root) && !existsSync(store) && !existsSync(log), 'Dry run must not enqueue anything')
  for (let index = 0; index < 2; index++) {
    execFileSync(bash, ['-c', script], { env })
    assert.equal(existsSync(join(root, '.state/pending')), autoSync)
    const deployed = readObject(join(root, 'catalog.json'))
    const consumer = object(deployed['entries'])
    const retained = object(readObject(join(root, '.state/retained.json'))['entries'])
    assert(Object.values(consumer).every((entry) => object(entry)['enabled'] === true))
    assert.equal(deployed['defaultStore'], 'media')
    assert(Object.values(consumer).every((entry) => (object(entry)['store'] ?? 'media') === 'media'))
    const tiers = object(deployed['cacheTiers'])
    assert.deepEqual(object(object(deployed['storeMounts'])['media']), {
      source: '192.168.1.200:/media/models',
      types: ['nfs', 'nfs4'],
    })
    assert.deepEqual(object(object(tiers['scratch'])['mountSpec']), {
      source: '/dev/disk/by-uuid/c9a382d4-e7d4-4d91-b4e5-2bf9cb464110',
      types: ['ext4'],
    })
    assert.equal(object(tiers['scratch'])['mount'], '/mnt/scratch')
    assert.equal(object(deployed['stores'])['scratch'], '/mnt/scratch/models')
    assert.equal(object(tiers['install'])['maxBytes'], 200_000_000_000)
    assert.equal(object(tiers['install'])['modelBelowBytes'], 50_000_000_000)
    assert.equal(object(tiers['scratch'])['modelBelowBytes'], 200_000_000_000)
    assert(existsSync(join(root, 'source-by-name')))
    assert(Object.keys(consumer).every((alias) => !Object.hasOwn(retained, alias)))
    assert(Object.hasOwn(retained, 'h3-taomate-lora'))
    assert(existsSync(store))
    assert(!existsSync(scratch), 'Activation must leave the unmounted scratch store absent')
    assert(!existsSync(join(root, 'readiness.json')), 'Activation must not run downloads inline')
  }
  if (autoSync) {
    const requests = readFileSync(log, 'utf8').trimEnd().split('\n')
    assert.equal(requests.length, 4, 'Unchanged switches must also enqueue a sync')
    assert(requests.every((request) => request.includes('--user start --no-block local-models-sync.')))
  } else {
    assert(!existsSync(log), 'Paused synchronization must not start either unit')
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.stdout.write(
  'Rendered activation passes dry-run, first-switch, unchanged-switch and sync policy checks\n',
)
