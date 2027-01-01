import { spawnSync } from 'node:child_process'
import { closeSync, constants, lstatSync, openSync, readFileSync, readSync, readlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

const [, , root, main, prefix] = process.argv
function files(kind) {
  const bytes = readFileSync(prefix + '.' + kind)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).split('\0').filter(Boolean)
}
function save(kind, names) {
  writeFileSync(prefix + '.' + kind, names.length ? names.join('\0') + '\0' : '')
}

const tracked = new Set(files('tracked'))
const ignored = new Set(files('ignored'))
const candidates = new Set([...files('tmp'), ...files('untracked'), ...ignored])
const pins = new Set()
const markers = new Map()
const discarded = new Map()

function pin(path) {
  for (let dir = path; dir !== '.'; dir = dirname(dir)) pins.add(dir)
}
function plain(path) {
  return lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()
}
function readPrefix(path, limit = 512) {
  const fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const bytes = Buffer.alloc(limit)
    let length = 0
    while (length < limit) {
      const read = readSync(fd, bytes, length, limit - length)
      if (!read) break
      length += read
    }
    return bytes.subarray(0, length).toString()
  } finally {
    closeSync(fd)
  }
}

function manifest(file) {
  if (!candidates.has(file) && !tracked.has(file)) return
  if (!plain(file)) return
  const size = lstatSync(join(root, file)).size
  if (size > 16 * 1024 * 1024) return
  try {
    return JSON.parse(readPrefix(file, size))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

const evidence = /(^|\/)(gallery|reports?|originals?|assets?|references?|evidence|test-results)([./_-]|$)/iu
const notes = /\.(?:md|html?|txt|jsonl?|ya?ml)$/iu
const links = []
let remaining = 16 * 1024 * 1024
for (const file of tracked) pin(dirname(file))
for (const file of candidates) {
  if (file.endsWith('/') || basename(file) === '.tmp-sweep-keep') throw Error('nested checkout or pin: ' + file)
  const path = join(root, file)
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) {
    const target = relative(root, resolve(dirname(path), readlinkSync(path)))
    if (target && !target.startsWith('../') && !file.includes('node_modules/')) pin(target)
    continue
  }
  if (!stat.isFile()) throw Error('unsupported file: ' + file)
  if (notes.test(file) && !/(^|\/)(node_modules|site-packages|\.fingerprint)\//u.test(file)) {
    remaining -= stat.size
    if (remaining >= 0) links.push(readPrefix(file, stat.size))
  }
  const dir = dirname(file)
  if (dir === '.' || dir === '.tmp') continue
  switch (basename(file)) {
    case 'CACHEDIR.TAG':
      if (readPrefix(file).startsWith('Signature: 8a477f597d28d172789f06886806bc55')) markers.set(dir, 'cache')
      break
    case '.package-lock.json': {
      const parent = dirname(dir)
      if (basename(dir) !== 'node_modules' || !manifest(join(parent, 'package.json'))) break
      const locked = manifest(join(parent, 'package-lock.json'))?.packages
      const installed = manifest(file)?.packages
      if (!locked || !installed) break
      const packages = new Set()
      for (const [name, pkg] of Object.entries(installed)) {
        if (!/^node_modules\/(?:@[^/]+\/)?[^/]+$/u.test(name) || name.split('/').includes('..') ||
            !pkg?.version || !pkg.integrity || pkg.integrity !== locked[name]?.integrity ||
            pkg.version !== locked[name]?.version) continue
        if (manifest(join(parent, name, 'package.json'))?.version === pkg.version) packages.add(name)
      }
      if (packages.size) markers.set(dir, packages)
      break
    }
    case 'pyvenv.cfg':
      if (/^home *=/mu.test(readPrefix(file)) && lstatSync(join(root, dir, 'bin/python'), { throwIfNoEntry: false }) &&
          ['requirements.txt', 'uv.lock', 'poetry.lock'].some(name => plain(join(dirname(dir), name)))) {
        markers.set(dir, 'venv')
      }
      break
    case 'CMakeCache.txt':
      if (readPrefix(file).startsWith('# This is the CMakeCache file.')) markers.set(dir, 'cmake')
      break
  }
}

// A path used by tracked source must survive even under a tagged cache.
const checked = new Set()
function referenced(dir) {
  if (!dir.startsWith('.tmp/')) return false
  const entry = dir.split('/').slice(0, 2).join('/')
  if (!checked.has(entry)) {
    const result = spawnSync('safe-git', ['--main', main, '-C', root, 'grep', '-q', '--cached', '-IF', '-e', entry, '--'])
    if (result.status !== 1 || remaining < 0 ||
        links.some(text => text.includes(entry) || text.includes('../' + basename(entry) + '/'))) pins.add(entry)
    checked.add(entry)
  }
  return pins.has(entry)
}

function output(file) {
  if (tracked.has(file) || evidence.test(file)) return
  let dir = dirname(file)
  if (basename(dir) === '__pycache__' && file.endsWith('.pyc')) {
    if (!pins.has(dir) && !referenced(dir) && plain(file)) return dir
    return
  }
  for (; dir !== '.'; dir = dirname(dir)) {
    const kind = markers.get(dir)
    if (!kind) continue
    if (pins.has(dir) || referenced(dir)) return
    const name = file.slice(dir.length + 1)
    if (kind instanceof Set) {
      if (name === '.package-lock.json') return dir
      if (name.startsWith('.bin/') && lstatSync(join(root, file)).isSymbolicLink()) {
        const target = resolve(root, dirname(file), readlinkSync(join(root, file)))
        const local = relative(join(root, dirname(dir)), target)
        if ([...kind].some(pkg => local.startsWith(pkg + '/'))) return dir
      }
      const pkg = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')
      if (name !== pkg && kind.has('node_modules/' + pkg)) return dir
      return
    }
    if (!plain(file)) return
    if (kind === 'venv' && /^(pyvenv\.cfg|bin\/[^/]+|lib\/python\d+\.\d+\/site-packages\/.*)$/u.test(name)) return dir
    if (kind === 'cmake' && /^CMakeFiles\/.*\.(o|obj|o\.d|pch)$/u.test(name)) return dir
    if (kind === 'cache' && (/^(CACHEDIR\.TAG|\.rustc_info\.json)$/u.test(name) ||
        /\.(rlib|rmeta|o|o\.d|a|obj|pch|pyc)$/u.test(name) ||
        /^(debug|release)\/(deps\/[^/]+-[0-9a-f]{16}(\.d|\.so)?|incremental\/.*\/(dep-graph|query-cache|work-products)\.bin)$/u.test(name) ||
        (basename(dir) === '.ruff_cache' && /^\d+\.\d+\.\d+\/\d+$/u.test(name)))) return dir
  }
}

const tmp = [], untracked = [], blockers = []
for (const file of candidates) {
  const dir = output(file)
  if (dir) discarded.set(file, dir)
  else if (file.startsWith('.tmp/')) tmp.push(file)
  else if (ignored.has(file)) blockers.push(file)
  else untracked.push(file)
}
if (untracked.length && tmp.some(file => file === '.tmp/untracked' || file.startsWith('.tmp/untracked/'))) {
  throw Error('overlapping .tmp and untracked archive paths')
}
save('copy-tmp', tmp.map(file => file.slice(5)))
save('copy-untracked', untracked)
save('discard', [...discarded.keys()])
save('blocked', blockers)
const counts = new Map()
for (const dir of discarded.values()) counts.set(dir, (counts.get(dir) ?? 0) + 1)
for (const [dir, count] of counts) console.log(count + ' reproducible file(s) under ' + dir)
