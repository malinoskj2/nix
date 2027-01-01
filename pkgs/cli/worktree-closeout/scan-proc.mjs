import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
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

function processInode(directory) {
  try {
    return statSync(directory, { bigint: true }).ino
  } catch (error) {
    if (vanished(error)) return undefined
    throw error
  }
}

function processStatus(directory) {
  let status
  try {
    status = readFileSync(`${directory}/status`, 'utf8')
  } catch (error) {
    if (vanished(error) && processInode(directory) === undefined) return undefined
    throw error
  }
  const name = /^Name:\t(.+)$/mu.exec(status)?.[1]
  const uids = /^Uid:\s+\d+\s+(\d+)\s+\d+\s+(\d+)$/mu.exec(status)
  if (!name || !uids) throw new Error('process status has no name or UID')
  // Effective and filesystem UIDs reflect the process's access, even for setuid helpers.
  // Proc inode ownership can be root even for a nondumpable process running as this user.
  const owned = uids.slice(1).some(uid => callerUids.has(Number(uid)))
  const ownedOnly = callerUids.size === 1 && uids.slice(1).every(uid => callerUids.has(Number(uid)))
  const parent = /^PPid:\t(\d+)$/mu.exec(status)?.[1]
  const exited = /^State:\t[ZX]\b/mu.test(status) && /^Threads:\t1$/mu.test(status)
  const noNewPrivs = /^NoNewPrivs:\t1$/mu.test(status)
  const seccomp = /^Seccomp:\t2$/mu.test(status)
  const nested = /^NSpid:\s+\d+\s+\d+/mu.test(status)
  return { name, owned, ownedOnly, parent, exited, noNewPrivs, seccomp, nested }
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
  for (let attempt = 0; ; attempt++) {
    try {
      return read()
    } catch (error) {
      if (vanished(error)) {
        if (descriptor || !process.owned) return undefined
        const current = processStatus(directory)
        if (!current || current.exited) return undefined
        // exit_fs can drop cwd before the task becomes a zombie. Give it one
        // short grace period, then require a readable entry or evidence of exit.
        if (attempt === 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
          continue
        }
      }
      if (skipUnreadable(error)) return undefined
      throw error
    }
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

const passtName = /^(?:passt|pasta)(?:\.[a-z0-9_+-]+)?$/u
const passtPathLongOptions = new Set([
  '--pcap',
  '--log-file',
  '--pid',
  '--socket',
  '--socket-path',
  '--conf-path',
  '--repair-path',
  '--netns',
  '--userns',
])
const passtPathShortOptions = new Set(['p', 'l', 'P', 's', 'c'])

function pathOutsideRoots(value) {
  if (!value || !value.startsWith('/')) return false
  if (value.split('/').includes('..')) return false
  const normalized = value.replace(/\/+$/u, '') || '/'
  return !inside(normalized, roots)
}

function hasIsolatedEmptyRoot(directory) {
  let mountinfo
  try {
    mountinfo = readFileSync(`${directory}/mountinfo`, 'utf8').trim()
  } catch {
    return false
  }
  const lines = mountinfo ? mountinfo.split('\n') : []
  if (lines.length !== 1) return false
  const separator = lines[0].indexOf(' - ')
  if (separator < 0) return false
  const before = lines[0].slice(0, separator).split(' ')
  const after = lines[0].slice(separator + 3).split(' ')
  if (before.length < 6 || after.length < 3) return false
  const mountPoint = before[4]
  const mountOptions = before[5].split(',')
  const fsType = after[0]
  const superOptions = after[2].split(',')
  return (
    mountPoint === '/' &&
    mountOptions.includes('ro') &&
    fsType === 'tmpfs' &&
    superOptions.includes('ro') &&
    (superOptions.includes('size=0k') || superOptions.includes('nr_inodes=2'))
  )
}

function passtCmdlineSafe(directory) {
  let raw
  try {
    raw = readFileSync(`${directory}/cmdline`, 'utf8')
  } catch {
    return false
  }
  const args = raw.endsWith('\0') ? raw.slice(0, -1).split('\0') : raw.split('\0')
  if (!args[0] || !passtName.test(basename(args[0]))) return false
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') break
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const flag = eq < 0 ? arg : arg.slice(0, eq)
      if (!passtPathLongOptions.has(flag)) continue
      const value = eq < 0 ? args[++i] : arg.slice(eq + 1)
      if (!pathOutsideRoots(value)) return false
    } else if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        if (!passtPathShortOptions.has(arg[j])) continue
        const value = j + 1 < arg.length ? arg.slice(j + 1) : args[++i]
        if (!pathOutsideRoots(value)) return false
        break
      }
    }
  }
  return true
}

// pasta/passt isolates itself in a user namespace with an empty read-only tmpfs root and
// seccomp filter, making /proc/<pid>/{cwd,fd,maps} EACCES to host processes of the same UID.
function isolatedPasst(directory, status) {
  return (
    passtName.test(status.name) &&
    status.noNewPrivs &&
    status.seccomp &&
    hasIsolatedEmptyRoot(directory) &&
    passtCmdlineSafe(directory)
  )
}

// Every login starts these three, and not even their own user can read them, so after a restart
// they are newer than every checkout. A name alone proves nothing, as any process can take it.
const loginUnits = new Map([
  ['systemd', 'init.scope'],
  ['(sd-pam)', 'init.scope'],
  ['ssh-agent', 'app.slice/ssh-agent.service'],
])

function loginProcess(directory, status) {
  const uid = process.getuid()
  const unit = loginUnits.get(status.name)
  if (unit === undefined || !status.ownedOnly) return undefined
  try {
    const cgroup = readFileSync(`${directory}/cgroup`, 'utf8')
    if (cgroup !== `0::/user.slice/user-${uid}.slice/user@${uid}.service/${unit}\n`) return undefined
    const [program, ...args] = readFileSync(`${directory}/cmdline`, 'utf8').replace(/\0+$/u, '').split('\0')
    if (status.name === 'systemd') {
      // It restarts itself with --deserialize when systemd is updated.
      const manager = status.parent === '1' && basename(program) === 'systemd' && pathOutsideRoots(program) &&
        /^--user(?: --deserialize[= ]\d+)?$/u.test(args.join(' '))
      return manager ? 'systemd user manager' : undefined
    }
    const parent = `/proc/${status.parent}`
    const manager = processStatus(parent)
    if (manager?.name !== 'systemd' || loginProcess(parent, manager) === undefined) return undefined
    if (status.name === '(sd-pam)') {
      return program === '(sd-pam)' && args.length === 0 ? 'login helper of the systemd user manager' : undefined
    }
    if (basename(program) !== 'ssh-agent' || !pathOutsideRoots(program)) return undefined
    for (let i = 0; i < args.length; i += 2) {
      const value = args[i + 1]
      if (!(args[i] === '-a' && pathOutsideRoots(value)) && !(args[i] === '-t' && /^\w+$/u.test(value))) return undefined
    }
    return 'ssh-agent of the login session'
  } catch {
    return undefined
  }
}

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
    // A reused PID gets a new proc directory even within the same clock tick.
    const inode = processInode(directory)
    if (inode === undefined) continue
    const status = processStatus(directory)
    if (!status) continue
    command = status.name
    let older
    let helper
    const reference = status.exited ? undefined : findReference(directory, status, error => {
      if (!status.owned) {
        skipped.set(pid, pid)
        return true
      }
      // A long-lived server can open samples after launch, including through a shared mount.
      if (status.name === 'zword-mcp') {
        const scope = status.nested ? 'nested PID namespace' : 'local PID namespace'
        throw new Error(`${error.message} (${scope}). Retry after the owning session finishes and the server exits.`)
      }
      if (!allowUninspectable) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') return false
        older ??= predatesCheckout(directory)
        if (!older) {
          helper ??= isolatedPasst(directory, status) ? 'isolated passt helper' : loginProcess(directory, status)
          if (!helper) return false
        }
      }
      if (!skipped.has(pid)) {
        const reason = allowUninspectable
          ? '--allow-uninspectable'
          : older
            ? 'older than the worktree'
            : helper
        skipped.set(pid, `${pid} (${JSON.stringify(commandName(directory, command))}, ${reason})`)
      }
      return true
    }, helper => {
      skipped.set(pid, `${pid} (${JSON.stringify(helper)}, sandbox helper with only its working directory in the checkout)`)
    })
    const current = processInode(directory)
    if (current !== undefined && current !== inode) throw new Error('PID changed during inspection')
    if (reference === undefined) continue
    process.stderr.write(`worktree-closeout: PID ${pid} (${commandName(directory, command)}) holds ${reference}\n`)
    process.exitCode = 1
  } catch (error) {
    process.stderr.write(`worktree-closeout: cannot inspect PID ${pid} (${command}): ${error.message}\n`)
    process.exitCode = 1
  }
}
for (const note of skipped.values()) process.stdout.write(`${note}\n`)
