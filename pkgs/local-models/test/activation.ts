import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
assert.equal(service['Install'], undefined, 'Only a person starts a sync')
assert.equal(object(service['Unit'])['X-SwitchMethod'], 'keep-old')
const settings = object(service['Service'])
assert.equal(settings['Type'], 'oneshot')
assert.notEqual(settings['RemainAfterExit'], true)
assert.equal(settings['Restart'], undefined)
assert.equal(settings['RestartForceExitStatus'], 75)
assert.equal(settings['SetCredential'], 'hf-token:unconfigured')

const home = mkdtempSync(join(tmpdir(), 'local-models-activation-'))
try {
  const root = join(home, '.local/share/models')
  const bash = value('TEST_BASH')
  const store = join(home, 'install-store')
  const scratch = join(home, 'unmounted-scratch', 'models')
  const script = `set -eu\nrun() { if [ -z "\${DRY_RUN_CMD:-}" ]; then "$@"; fi; }\n${activation
    .replaceAll(value('INSTALL_STORE'), store)
    .replaceAll(value('MODEL_ROOT'), root)
    .replaceAll('/mnt/scratch/models', scratch)}`
  const env = { PATH: process.env['PATH'], HOME: home }
  execFileSync(bash, ['-c', script], { env: { ...env, DRY_RUN_CMD: 'echo' } })
  assert(!existsSync(root) && !existsSync(store), 'Dry run must not create anything')
  for (let index = 0; index < 2; index++) {
    execFileSync(bash, ['-c', script], { env })
    assert(!existsSync(join(root, '.state/pending')), 'Activation must not request a sync')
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
      types: ['xfs'],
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
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.stdout.write(
  'Rendered activation passes dry-run, first-switch and unchanged-switch checks\n',
)
