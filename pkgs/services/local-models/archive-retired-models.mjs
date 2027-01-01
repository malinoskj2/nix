import { execFileSync } from 'node:child_process'
import { closeSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const targets = [
  ['wan2.1-flf2v', 'cb605d731a38219ecd62a3f79c88480112db5e56', 'd199868afcca04a6d6f5b209558a350e1164eca8faf10967cf830c23a804621b'],
  ['qwen3.8-27b', 'e3dc80c9e68f9ea5ba34acf53040c1c9766798e0', 'b0ed73b87d2141428183571badc5b52191820bd31bfb0ef45f4a53ad45d1465b'],
  ['qwen3.8-27b-uncensored', '7ac50119c01c6a42db5cd615015ad1f7abf01989', 'fe160c30e62532566f7e69adfc51aaf6be7b382d42ed2853e4375e6d86418240'],
]

const [mode, ...extra] = process.argv.slice(2)
if (!['--preview', '--apply'].includes(mode) || extra.length) {
  console.error('Usage: node pkgs/services/local-models/archive-retired-models.mjs --preview|--apply')
  process.exit(2)
}

const apply = mode === '--apply'
const checkout = fileURLToPath(new URL('../../../', import.meta.url))
const root = resolve(process.env.MODEL_ROOT ?? join(process.env.HOME, '.local/share/models'))
const catalog = json(join(root, 'catalog.json'))
const scratch = '/mnt/scratch/models'
const media = '/mnt/media-models'

function json(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function optional(operation) {
  try {
    return operation()
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
    throw error
  }
}

function inside(path, base) {
  const suffix = relative(base, path)
  return suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix)
}

function mountIdentity(path, spec) {
  statSync(`${path}/.`)
  const handle = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY)
  try {
    const id = /^mnt_id:\s*(\d+)$/mu.exec(readFileSync(`/proc/self/fdinfo/${handle}`, 'utf8'))?.[1]
    const result = JSON.parse(execFileSync('findmnt', ['--json', '--mountpoint', path, '--output', 'SOURCE,FSTYPE,ID,FSROOT'], { encoding: 'utf8' }))
    const mount = id === undefined ? undefined : result.filesystems.find(row => String(row.id) === id)
    const actual = mount?.source
    const sourceMatches = actual === spec.source ||
      (actual?.startsWith('/dev/') && spec.source.startsWith('/dev/') && realpathSync(actual) === realpathSync(spec.source))
    if (!sourceMatches || mount?.fsroot !== '/' || mount.fstype === 'autofs' ||
      !spec.types.includes(mount.fstype) || realpathSync(path) !== path) {
      throw new Error(`Unexpected mount at ${path}`)
    }
    return id
  } finally {
    closeSync(handle)
  }
}

const scratchTier = catalog.cacheTiers?.scratch
if (catalog.stores?.[scratchTier?.store] !== scratch || scratchTier.mount !== dirname(scratch) ||
  catalog.stores?.[catalog.defaultStore] !== media || targets.some(([alias]) => Object.hasOwn(catalog.entries, alias))) {
  throw new Error('Run against the deployed retirement catalog on home')
}
if (apply && process.env.LOCAL_MODELS_READ_ONLY === '1') throw new Error('Archive apply requires the host')

const scratchMount = () => mountIdentity(scratchTier.mount, scratchTier.mountSpec)
const mediaMount = () => mountIdentity(media, catalog.storeMounts[catalog.defaultStore])
const scratchId = scratchMount()
const mediaId = mediaMount()
const leases = join(root, '.state', 'tier-leases')
if (apply) {
  ensureDirectory(leases, root)
}

function checkMounts() {
  if (scratchMount() !== scratchId || mediaMount() !== mediaId || realpathSync(scratch) !== scratch) {
    throw new Error('An archive or scratch mount changed')
  }
}

function realFile(path, area, size) {
  const real = optional(() => realpathSync(path))
  if (real === undefined) return undefined
  const info = statSync(real, { bigint: true })
  if (!inside(real, area) || !info.isFile() || info.size !== BigInt(size)) {
    throw new Error(`Unexpected source, archive path or size at ${path}`)
  }
  return { real, info }
}

function ensureDirectory(path, boundary) {
  if (!inside(path, boundary)) throw new Error(`Directory outside ${boundary}: ${path}`)
  const current = optional(() => realpathSync(path))
  if (current === path) return
  if (current !== undefined || optional(() => lstatSync(path))) throw new Error(`Unexpected directory: ${path}`)
  ensureDirectory(dirname(path), boundary)
  if (apply) mkdirSync(path)
}

function archiveFile(source, destination, size) {
  if (optional(() => lstatSync(destination))) {
    if (realFile(destination, media, size) === undefined) throw new Error(`Broken archive path: ${destination}`)
    console.log(`Keep ${destination}`)
    return
  }
  checkMounts()
  ensureDirectory(dirname(destination), media)
  console.log(`${apply ? 'Archive' : 'Would archive'} ${source.real} -> ${destination}`)
  if (!apply) return
  const staging = mkdtempSync(join(dirname(destination), '.retirement-partial-'))
  const partial = join(staging, 'data')
  try {
    execFileSync('rsync', ['-a', '--partial', '--', source.real, partial], { stdio: 'inherit' })
    const current = statSync(source.real, { bigint: true })
    if (current.dev !== source.info.dev || current.ino !== source.info.ino || current.ctimeNs !== source.info.ctimeNs) {
      throw new Error(`Source changed during copy: ${source.real}`)
    }
    checkMounts()
    linkSync(partial, destination)
    unlinkSync(partial)
    rmdirSync(staging)
  } catch (error) {
    console.error(`Archive publication failed. Staging directory: ${staging}`)
    throw error
  }
}

for (const [alias, commit, key] of targets) {
  const history = JSON.parse(execFileSync('git', ['show', `${commit}:pkgs/local-models/catalog.json`], { cwd: checkout, encoding: 'utf8' }))
  const files = history.entries[alias].files
  const lease = apply ? openSync(join(leases, alias), 'a') : undefined
  try {
    if (lease !== undefined) execFileSync('flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'inherit', lease] })
    const tier = join(scratch, 'tier-cache', `${alias}-${key}`)
    const marker = optional(() => json(join(tier, 'manifest.json')))
    if (marker !== undefined && (marker.alias !== alias || marker.key !== key || marker.generated === true)) {
      throw new Error(`Unexpected tier manifest: ${tier}`)
    }
    for (const { repository, revision, path, target, size } of files) {
      const snapshot = join('huggingface', `models--${repository.replace('/', '--')}`, 'snapshots', revision, path)
      const destination = join(media, snapshot)
      const tierSource = marker?.inventory?.[target] === size ? realFile(join(tier, 'model', target), tier, size) : undefined
      const source = tierSource ?? realFile(join(scratch, snapshot), scratch, size)
      const archived = realFile(destination, media, size)
      if (source === undefined && archived === undefined) {
        console.log(`No scratch source for ${alias}/${target}`)
        continue
      }
      if (source !== undefined) archiveFile(source, destination, size)
      else console.log(`Keep ${destination}`)
      if (tierSource === undefined) continue
      const view = join(root, 'views', alias, key, target)
      ensureDirectory(dirname(view), root)
      const existing = optional(() => lstatSync(view))
      if (existing) {
        if (!existing.isSymbolicLink() || resolve(dirname(view), readlinkSync(view)) !== destination) {
          throw new Error(`Unexpected historical view: ${view}`)
        }
      } else {
        console.log(`${apply ? 'Link' : 'Would link'} ${view} -> ${destination}`)
        if (apply) symlinkSync(destination, view)
      }
    }
  } finally {
    if (lease !== undefined) closeSync(lease)
  }
}
