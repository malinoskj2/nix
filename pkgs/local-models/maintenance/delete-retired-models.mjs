import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const modelRoot = '/home/jesse/.local/share/models'
const media = '/mnt/media-models'
const scratch = '/mnt/scratch/models'
const aliases = [
  'qwen-image-edit-2509',
  'qwen-image-edit-2509-nf4',
  'hy-pano-2.0-qwen-lora',
  'qwen3-vl-8b-instruct',
  'qwen3.8-27b',
  'qwen3.8-27b-uncensored',
  'qwen3.8-flash-next',
  'qwen3.8-flash-next-uncensored',
]
const deployedPath = join(modelRoot, 'catalog.json')
const [mode, manifest, nextCatalogPath, ...extra] = process.argv.slice(2)
assert(
  manifest && !extra.length && (mode === '--dry-run' || (mode === '--apply' && !nextCatalogPath)),
  'Usage: node delete-retired-models.mjs --dry-run MANIFEST [REVIEWED_CATALOG] or --apply MANIFEST',
)

function readReviewed(path, expectedDigest) {
  const bytes = readFileSync(path)
  const actual = createHash('sha256').update(bytes).digest('hex')
  assert.equal(actual, expectedDigest, 'Digest mismatch against reviewed file: ' + path)
  return JSON.parse(bytes.toString('utf8'))
}

const catalog = readReviewed(nextCatalogPath ?? deployedPath, 'b1b57dd330057c5180260c2ff82c9e2b0bfefecba8e139c8b1df79439cb407bd')
const retainedPath = nextCatalogPath ? join(dirname(nextCatalogPath), 'retained.json') : join(modelRoot, '.state', 'retained.json')
const retained = readReviewed(retainedPath, '49cd71566ab2e0e5eee9f38f9a95aea63bb270c33c0e8e797722fa64e85cd41a')
const items = readReviewed(manifest, 'bf3c4afd0cd8f110a87bb6f8da450507dc741051746626f5dcf0077a6e601d63')
const entries = { ...catalog.entries, ...retained.entries }
for (const alias of aliases) assert(!Object.hasOwn(catalog.entries, alias), 'Retired alias still in catalog: ' + alias)

function diskPath(path) {
  return join(realpathSync(dirname(path)), basename(path))
}

function metadata(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  assert(stat.isFile() || stat.isSymbolicLink(), 'Expected a file or symlink: ' + path)
  return {
    bytes: stat.size,
    allocated: stat.blocks * 512,
    inode: stat.ino,
    links: stat.nlink,
    link: stat.isSymbolicLink() ? readlinkSync(path) : null,
  }
}

function mountId(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    const info = readFileSync('/proc/self/fdinfo/' + fd, 'utf8')
    const id = /^mnt_id:\s*(\d+)$/mu.exec(info)?.[1]
    assert(id, 'No mount ID for ' + directory)
    return id
  } finally {
    closeSync(fd)
  }
}

function mountedFilesystem(directory) {
  // An open directory identifies the effective mount even where autofs and
  // its NFS mount share the same target.
  const id = mountId(directory)
  const { filesystems } = JSON.parse(execFileSync('findmnt', [
    '--kernel=mountinfo', '--list', '--id', id, '--json',
    '--output', 'ID,TARGET,SOURCE,FSTYPE,OPTIONS,UUID,FSROOT',
  ], { encoding: 'utf8' }))
  assert(filesystems?.length === 1 && String(filesystems[0].id) === id, 'Ambiguous mount for ' + directory)
  return filesystems[0]
}

function requireWritable(mount) {
  assert(mount.options.split(',').includes('rw'), 'Expected a writable mount at ' + mount.target)
}

function preflightMounts() {
  const mediaMount = mountedFilesystem(join(media, 'huggingface'))
  assert.equal(mediaMount.target, media, 'Unexpected media mount target')
  assert.equal(mediaMount.source, '192.168.1.200:/media/models', 'Unexpected media source')
  assert.equal(mediaMount.fstype, 'nfs4', 'Unexpected media filesystem')
  assert.equal(mediaMount.fsroot, '/', 'Expected the full media export')
  requireWritable(mediaMount)

  const scratchMount = mountedFilesystem(scratch)
  assert.equal(scratchMount.target, '/mnt/scratch', 'Unexpected scratch mount target')
  assert.equal(scratchMount.fstype, 'ext4', 'Unexpected scratch filesystem')
  assert.equal(scratchMount.fsroot, '/', 'Expected the full scratch filesystem')
  assert.equal(scratchMount.uuid, 'c9a382d4-e7d4-4d91-b4e5-2bf9cb464110', 'Unexpected scratch UUID')
  requireWritable(scratchMount)

  const rootMount = mountedFilesystem(modelRoot)
  requireWritable(rootMount)
  return { [media]: mediaMount.id, [scratch]: scratchMount.id, [modelRoot]: rootMount.id }
}

function addChain(paths, path) {
  for (let depth = 0; depth < 40; depth++) {
    paths.add(path)
    try {
      path = diskPath(path)
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    paths.add(path)
    const item = metadata(path)
    if (!item?.link) return
    path = resolve(dirname(path), item.link)
  }
  throw new Error('Symlink cycle at ' + path)
}

function snapshotPath(store, file) {
  return join(store, 'huggingface', 'models--' + file.repository.replace('/', '--'), 'snapshots', file.revision, file.path)
}

function canonicalPath(store, file) {
  if (file.repository) return snapshotPath(store, file)
  if (file.url) return join(store, 'files', file.sha256, file.path)
  if (file.storePath) {
    const digest = createHash('sha256').update(JSON.stringify(file.storePath)).digest('hex')
    return join(store, 'files', digest, basename(file.storePath))
  }
  throw new Error('Unknown model catalog file type')
}

const mounts = preflightMounts()
const protectedPaths = new Set()
for (const [alias, entry] of Object.entries(entries)) {
  const references = [...(entry.dependencies ?? []), ...Object.values(entry.views ?? {}), entry.base]
  assert(!references.some(reference => aliases.includes(reference)), 'Retired dependency in ' + alias)
  const store = catalog.stores[entry.store ?? catalog.defaultStore]
  for (const file of entry.files) {
    addChain(protectedPaths, canonicalPath(store, file))
    if (file.storePath) addChain(protectedPaths, file.storePath)
    if (file.repository) {
      addChain(protectedPaths, join(store, 'huggingface', 'models--' + file.repository.replace('/', '--'), 'blobs', file.sha256 ?? file.gitSha1))
    }
    for (const directory of ['by-name', 'source-by-name']) {
      addChain(protectedPaths, join(modelRoot, directory, alias, file.target))
    }
  }
}

const uncensored = 'qwen4-35b-a3b-uncensored'
for (const alias of [uncensored, 'qwen4-35b-a3b', 'qwen-image', 'hy-world-2.0']) {
  assert(catalog.entries[alias]?.enabled, 'Expected retained alias ' + alias)
}
for (const file of catalog.entries[uncensored].files) {
  const source = canonicalPath(media, file)
  assert.equal(statSync(source).size, file.size, 'Retained Qwen file unavailable: ' + source)
}

const protectedInodes = new Set()
for (const path of protectedPaths) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (file?.isFile() && file.nlink > 1) protectedInodes.add(file.dev + ':' + file.ino)
}
const groups = new Map()
const existing = []
const missing = []

function verifyFile({ path, alternateLink, ...expected }) {
  const actual = metadata(path)
  if (!actual) return
  assert.equal(diskPath(path), path, 'A parent path changed: ' + path)
  if (expected.link === null) assert.deepEqual(actual, expected, 'File metadata changed: ' + path)
  else {
    assert(
      actual.link === expected.link || (alternateLink !== undefined && actual.link === alternateLink),
      'Symlink destination changed: ' + path + ' -> ' + actual.link,
    )
  }
  assert(!protectedPaths.has(path), 'Remaining catalog references ' + path)
  const tier = path.startsWith(media + '/') ? media : path.startsWith(scratch + '/') ? scratch : modelRoot
  assert(tier !== modelRoot || path.startsWith(modelRoot + '/'), 'Unexpected path: ' + path)
  assert.equal(mountId(dirname(path)), String(mounts[tier]), 'Unexpected mount for ' + path)
  return { path, tier, ...actual }
}

for (const item of items) {
  const actual = verifyFile(item)
  if (!actual) {
    missing.push(item.path)
    continue
  }
  const { path, tier } = actual
  existing.push({ item, ...actual })
  if (actual.link === null) {
    const dev = lstatSync(path).dev
    const key = dev + ':' + actual.inode
    assert(!protectedInodes.has(key), 'A retained catalog file shares this inode: ' + path)
    const group = groups.get(key) ?? { tier, allocated: actual.allocated, links: actual.links, removing: 0 }
    group.removing++
    groups.set(key, group)
  }
}

const freed = Object.fromEntries([media, scratch, modelRoot].map(tier => [tier, 0]))
for (const group of groups.values()) {
  if (group.removing === group.links) freed[group.tier] += group.allocated
}
for (const { path, bytes, link } of existing) console.log([bytes, path, link ?? ''].join('\t'))
for (const path of missing) console.log([0, path, 'already missing'].join('\t'))
console.log('Allocated data bytes with every hardlink listed:', freed)

if (mode === '--apply') {
  const logPath = join(dirname(realpathSync(manifest)), 'model-deletion-unlinks.jsonl')
  const log = openSync(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  function record(path, result, error) {
    appendFileSync(log, JSON.stringify({ time: new Date().toISOString(), path, result, error }) + '\n')
    fsyncSync(log)
  }
  try {
    assert(fstatSync(log).isFile(), 'Expected a regular unlink log')
    for (const path of missing) record(path, 'already-missing')
    for (const { path, item } of existing) {
      try {
        if (!verifyFile(item)) {
          record(path, 'already-missing')
          continue
        }
        execFileSync('rm', ['--', path])
      } catch (error) {
        record(path, 'failed', error.message)
        throw error
      }
      record(path, 'removed')
    }
  } finally {
    closeSync(log)
  }
}
