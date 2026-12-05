import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'

const [, , quarantine, original, created, tickRate, allow] = process.argv
const allowUninspectable = allow === '1'
const roots = [quarantine, original]
const mapRoots = roots.map(path => path.replaceAll('\n', '\\012'))
const callerUids = new Set([process.getuid(), process.geteuid()])
const skipped = new Map()

function vanished(error) {
  return error.code === 'ENOENT' || error.code === 'ESRCH'
}

function processStatus(directory) {
  let status
  try {
    status = readFileSync(`${directory}/status`, 'utf8')
  } catch (error) {
    if (vanished(error)) return undefined
    throw error
  }
  const name = /^Name:\t(.+)$/mu.exec(status)?.[1]
  const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/mu.exec(status)
  if (!name || !uids) throw new Error('process status has no name or UID')
  // Proc inode ownership can be root even for a nondumpable process that runs as this user.
  const owned = uids.slice(1).some(uid => callerUids.has(Number(uid)))
  const exited = /^State:\t[ZX]\b/mu.test(status) && /^Threads:\t1$/mu.test(status)
  return { name, owned, exited }
}

function commandName(directory, fallback) {
  try {
    return basename(readlinkSync(`${directory}/exe`))
  } catch {
    return fallback
  }
}

function predatesCheckout(directory) {
  if (!/^[1-9]\d*$/u.test(created) || !/^[1-9]\d*$/u.test(tickRate)) return false
  try {
    const boot = /^btime (\d+)$/mu.exec(readFileSync('/proc/stat', 'utf8'))?.[1]
    const stat = readFileSync(`${directory}/stat`, 'utf8')
    // The command (field 2) can contain spaces and closing parentheses.
    const endOfCommand = stat.lastIndexOf(')')
    const start = endOfCommand < 0 ? undefined : stat.slice(endOfCommand + 1).trim().split(/\s+/u)[19]
    if (boot === undefined || !/^\d+$/u.test(start)) return false
    const rate = BigInt(tickRate)
    // Round the boot second and start tick up before comparing to the checkout's birth second.
    return (BigInt(boot) + 1n) * rate + BigInt(start) + 1n < BigInt(created) * rate
  } catch {
    return false
  }
}

function readEntry(directory, process, read, skipUnreadable, { descriptor = false } = {}) {
  try {
    return read()
  } catch (error) {
    if (!process.owned) return undefined
    if (vanished(error) && descriptor) return undefined
    if (vanished(error)) {
      const current = processStatus(directory)
      if (!current || current.exited) return undefined
    }
    if (skipUnreadable(error)) return undefined
    throw error
  }
}

function inside(target, boundaries) {
  return boundaries.some(root => target === root || target.startsWith(`${root}/`) || target === `${root} (deleted)`)
}

function findReference(directory, process, skipUnreadable) {
  const read = (operation, options) => readEntry(directory, process, operation, skipUnreadable, options)
  const readLink = (name, options) =>
    read(() => readlinkSync(`${directory}/${name}`), options)
  const cwd = readLink('cwd')
  if (cwd !== undefined && inside(cwd, roots)) return `cwd ${JSON.stringify(cwd)}`

  const descriptors = read(() => readdirSync(`${directory}/fd`)) ?? []
  for (const fd of descriptors) {
    const target = readLink(`fd/${fd}`, { descriptor: true })
    if (target !== undefined && inside(target, roots)) return `fd ${fd} ${JSON.stringify(target)}`
  }

  const maps = read(() => readFileSync(`${directory}/maps`, 'utf8')) ?? ''
  for (const line of maps.split('\n')) {
    // Address, permissions, offset, device and inode precede any path, which can contain spaces.
    const path = /^\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+(\/.*)$/u.exec(line)?.[1]
    if (path !== undefined && inside(path, mapRoots)) return `mapping ${JSON.stringify(path)}`
  }
}

for (const pid of readdirSync('/proc')) {
  if (!/^\d+$/u.test(pid)) continue
  const directory = `/proc/${pid}`
  let command = 'command unavailable'
  try {
    const status = processStatus(directory)
    if (!status || status.exited) continue
    command = status.name
    let older
    const reference = findReference(directory, status, error => {
      if (!allowUninspectable) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') return false
        older ??= predatesCheckout(directory)
        if (!older) return false
      }
      if (!skipped.has(pid)) skipped.set(pid, commandName(directory, command))
      return true
    })
    if (reference === undefined) continue
    process.stderr.write(`worktree-closeout: PID ${pid} (${commandName(directory, command)}) holds ${reference}\n`)
    process.exitCode = 1
  } catch (error) {
    process.stderr.write(`worktree-closeout: cannot inspect PID ${pid} (${command}): ${error.message}\n`)
    process.exitCode = 1
  }
}
for (const [pid, command] of skipped) process.stdout.write(`${pid} (${JSON.stringify(command)})\n`)
