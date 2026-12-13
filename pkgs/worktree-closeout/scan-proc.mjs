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
  const uids = /^Uid:\s+\d+\s+(\d+)\s+\d+\s+(\d+)$/mu.exec(status)
  if (!name || !uids) throw new Error('process status has no name or UID')
  // Effective and filesystem UIDs reflect the process's access, even for setuid helpers.
  // Proc inode ownership can be root even for a nondumpable process running as this user.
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

function checkoutStartLimit() {
  if (!/^[1-9]\d*$/u.test(created) || !/^[1-9]\d*$/u.test(tickRate)) return undefined
  try {
    const boot = /^btime (\d+)$/mu.exec(readFileSync('/proc/stat', 'utf8'))?.[1]
    if (boot === undefined) return undefined
    // Use the upper bound of the rounded boot time and the lower bound of the checkout birth time.
    return (BigInt(created) - BigInt(boot) - 1n) * BigInt(tickRate)
  } catch {
    return undefined
  }
}

const startLimit = checkoutStartLimit()

function predatesCheckout(directory) {
  if (startLimit === undefined || startLimit <= 0n) return false
  try {
    const stat = readFileSync(`${directory}/stat`, 'utf8')
    // Field 2 can contain spaces and closing parentheses. Start time is field 22.
    const endOfCommand = stat.lastIndexOf(')')
    const start = endOfCommand < 0 ? undefined : stat.slice(endOfCommand + 1).trim().split(/\s+/u)[19]
    return /^\d+$/u.test(start) && BigInt(start) + 1n < startLimit
  } catch {
    return false
  }
}

function readEntry(directory, process, read, skipUnreadable, { descriptor = false } = {}) {
  try {
    return read()
  } catch (error) {
    if (vanished(error)) {
      if (descriptor || !process.owned) return undefined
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

// A sandbox's port bridges and session daemons start in its worktree and run until the
// sandbox stops. A working directory alone doesn't stop Git removing the checkout.
const helpers = new Set([
  'socat',
  'socat1',
  'docker-init',
  'tini',
  'dbus-daemon',
  'pipewire',
  'pipewire-pulse',
  'wireplumber',
  'wayvnc',
  'sway',
  'Xwayland',
  '.swaybg-wrapped',
])

function helperName(directory) {
  try {
    const name = basename(readlinkSync(`${directory}/exe`))
    return helpers.has(name) ? name : undefined
  } catch {
    return undefined
  }
}

function findReference(directory, process, skipUnreadable, onHelperCwd) {
  const read = (operation, options) => readEntry(directory, process, operation, skipUnreadable, options)
  const readLink = (name, options) =>
    read(() => readlinkSync(`${directory}/${name}`), options)
  const cwd = readLink('cwd')
  let helperCwd
  if (cwd !== undefined && inside(cwd, roots)) {
    const helper = helperName(directory)
    if (helper === undefined) return `cwd ${JSON.stringify(cwd)}`
    helperCwd = helper
  }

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
  if (helperCwd !== undefined) onHelperCwd(helperCwd)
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
      if (!status.owned) {
        skipped.set(pid, pid)
        return true
      }
      if (!allowUninspectable) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') return false
        older ??= predatesCheckout(directory)
        if (!older) return false
      }
      if (!skipped.has(pid)) {
        const reason = allowUninspectable ? '--allow-uninspectable' : 'older than the worktree'
        skipped.set(pid, `${pid} (${JSON.stringify(commandName(directory, command))}, ${reason})`)
      }
      return true
    }, helper => {
      skipped.set(pid, `${pid} (${JSON.stringify(helper)}, sandbox helper with only its working directory in the checkout)`)
    })
    if (reference === undefined) continue
    process.stderr.write(`worktree-closeout: PID ${pid} (${commandName(directory, command)}) holds ${reference}\n`)
    process.exitCode = 1
  } catch (error) {
    process.stderr.write(`worktree-closeout: cannot inspect PID ${pid} (${command}): ${error.message}\n`)
    process.exitCode = 1
  }
}
for (const note of skipped.values()) process.stdout.write(`${note}\n`)
