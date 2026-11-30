import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statfsSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import assert from 'node:assert/strict'

const uuid = 'c9a382d4-e7d4-4d91-b4e5-2bf9cb464110'
const root = '/mnt/scratch/models'
const alias = 'deepseek-v4.1-flash-gguf-iq1s'
const revision = 'dfcee0ec8d6b874c6663eca0fc55d90ab32534c8'
const destination = join(root, 'test-cache', 'item-180', `ud-iq1-s-${revision}`)
const sourceCatalog = new URL('../../local-models/catalog.json', import.meta.url)
const mode = process.argv[2]
assert(['--sandbox-plan', '--dry-run', '--apply'].includes(mode),
  'Usage: node stage-iq1s.mjs --sandbox-plan|--dry-run|--apply')

function mount(args) {
  return execFileSync('findmnt', ['--noheadings', '--raw', ...args], { encoding: 'utf8' }).trim()
}

if (mode === '--sandbox-plan') {
  assert.match(mount(['--target', root, '--output', 'TARGET,FSTYPE,OPTIONS']), /^\/mnt\/scratch\/models ext4 ro(?:,|$)/u)
  console.log('Sandbox view verified. Host UUID and writable mount checks are still required.')
} else {
  const [target, found, type, fsroot, options] = mount([
    '--mountpoint', '/mnt/scratch', '--output', 'TARGET,UUID,FSTYPE,FSROOT,OPTIONS',
  ]).split(/\s+/u)
  assert(target === '/mnt/scratch' && found === uuid && type === 'ext4' && fsroot === '/' && options?.split(',').includes('rw'),
    'Expected a writable /mnt/scratch ext4 filesystem with the configured UUID')
  assert.equal(mount(['--target', root, '--output', 'UUID']), uuid, 'Model root must be on scratch')
}
const mediaMount = mount([
  '--target', '/mnt/media-models', '--types', 'nfs,nfs4', '--output', 'TARGET,SOURCE,FSTYPE',
])
assert.match(mediaMount, /^\/mnt\/media-models 192\.168\.1\.200:\/media\/models nfs4?$/u)

const entry = JSON.parse(readFileSync(sourceCatalog, 'utf8')).entries[alias]
const readiness = JSON.parse(readFileSync(join(root, 'readiness.json'), 'utf8')).entries[alias]
assert(entry.files.length === 5 && readiness?.status === 'ready' && readiness.store === 'media',
  'Expected the existing ready five-shard NFS entry')
const snapshot = '/mnt/media-models/huggingface/models--unsloth--DeepSeek-V4.1-Flash-1017-GGUF'
const mediaDevice = statSync('/mnt/media-models').dev
const sources = entry.files.map(file => {
  assert(file.revision === revision && file.repository === 'unsloth/DeepSeek-V4.1-Flash-1017-GGUF')
  assert.equal(basename(file.target), file.target)
  const link = join(root, 'by-name', alias, file.target)
  const path = realpathSync(link)
  assert.equal(path, join(snapshot, 'blobs', file.sha256), 'Alias must resolve to the verified blob')
  const stat = statSync(path)
  assert(stat.isFile() && stat.dev === mediaDevice && stat.size === file.size, `Incorrect source mount or size for ${file.target}`)
  return { ...file, path, link, stat, output: join(destination, file.target) }
})

// Refuse redirected paths, including a different filesystem nested under scratch.
let parent = root
for (const component of destination.slice(root.length + 1).split('/')) {
  parent = join(parent, component)
  const stat = lstatSync(parent, { throwIfNoEntry: false })
  assert(!stat || stat.isDirectory(), `Not a real directory: ${parent}`)
  if (stat) {
    assert.equal(stat.dev, statSync(root).dev, `Unexpected filesystem at ${parent}`)
    if (mode !== '--sandbox-plan') assert.equal(mount(['--target', parent, '--output', 'TARGET']), '/mnt/scratch')
  }
}
let required = 6_000_000_000
for (const file of sources) {
  const stat = lstatSync(file.output, { throwIfNoEntry: false })
  assert(!stat || (stat.isFile() && stat.nlink === 1 && stat.size <= file.size), `Unexpected destination: ${file.output}`)
  if (!stat || stat.size !== file.size || Math.trunc(stat.mtimeMs / 1000) !== Math.trunc(file.stat.mtimeMs / 1000)) {
    // rsync can keep a prior partial file and its new temporary file at once.
    required += file.size
  }
}
const { bavail, bsize } = statfsSync(root)
assert(bavail * bsize >= required, `Need ${required} free bytes on scratch including working space`)
console.log(`Destination ${destination}; ${sources.reduce((sum, file) => sum + file.size, 0)} bytes total`)

const destinationExisted = existsSync(destination)
if (mode === '--apply') mkdirSync(destination, { recursive: true, mode: 0o700 })
for (const file of sources) {
  const args = ['-a', '--partial', ...(mode === '--apply' ? [] : ['--dry-run', '--mkpath', '--itemize-changes'])]
  execFileSync('rsync', [...args, '--', file.path, file.output], { stdio: 'inherit' })
  const sourceStat = statSync(file.path)
  assert.equal(realpathSync(file.link), file.path)
  assert(sourceStat.size === file.size && sourceStat.mtimeMs === file.stat.mtimeMs && sourceStat.ino === file.stat.ino,
    `Source changed: ${file.path}`)
  if (mode === '--apply') {
    const staged = lstatSync(file.output)
    assert(staged.isFile() && staged.nlink === 1 && staged.size === file.size && staged.dev === statSync(root).dev,
      `Incorrect staged file: ${file.output}`)
  }
  console.log(`${file.size} ${file.target}`)
}
if (mode !== '--apply') {
  assert.equal(existsSync(destination), destinationExisted, 'Dry run changed the destination directory')
  console.log('Dry run only. No weights transferred.')
}
