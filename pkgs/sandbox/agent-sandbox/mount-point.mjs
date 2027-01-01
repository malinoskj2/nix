import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
} from 'node:fs'

const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW
const createFileFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

function components(path) {
  const parts = path.split('/').filter(Boolean)
  if (parts.some(part => part === '.' || part === '..')) {
    throw new Error(`refusing path with . or .. components in ${path}`)
  }
  return parts
}

function diagnostic(error, path, name) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return new Error(`refusing symlink ${name}. Replace it with a real directory or file before launching.`)
  }
  return new Error(`cannot prepare ${name} (${error.code ?? error.message})`)
}

function ensureDirectory(path) {
  try {
    return openSync(path, directoryFlags)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    mkdirSync(path)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  return openSync(path, directoryFlags)
}

function ensureFile(path) {
  try {
    closeSync(openSync(path, createFileFlags))
  } catch (error) {
    if (error.code !== 'EEXIST' || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw error
  }
}

function prepare(path, kind) {
  const parts = components(path)
  let parent = openSync('/', directoryFlags)
  let name = ''
  try {
    for (const [index, component] of parts.entries()) {
      name += `/${component}`
      // The proc link points to our open directory even if its name changes.
      // Each operation handles exactly one entry and never follows a symlink there.
      const entry = `/proc/self/fd/${parent}/${component}`
      try {
        if (kind === 'file' && index === parts.length - 1) {
          ensureFile(entry)
        } else {
          const directory = ensureDirectory(entry)
          closeSync(parent)
          parent = directory
        }
      } catch (error) {
        throw diagnostic(error, entry, name)
      }
    }
  } finally {
    closeSync(parent)
  }
}

try {
  const [root, kind, ...paths] = process.argv.slice(2)
  if (!root?.startsWith('/') || (kind !== 'dir' && kind !== 'file') || paths.length === 0) {
    throw new Error('expected an absolute root, dir or file, and relative mount paths')
  }
  for (const path of paths) {
    if (path === '' || path.startsWith('/')) throw new Error(`expected a relative mount path, got ${path}`)
    prepare(`${root}/${path}`, kind)
  }
} catch (error) {
  process.stderr.write(`agent-sandbox: ${error.message}\n`)
  process.exitCode = 1
}
