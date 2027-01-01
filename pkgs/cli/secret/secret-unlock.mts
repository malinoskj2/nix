import { spawn } from 'node:child_process'
import type { StdioOptions } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { closeSync, constants, openSync, promises as fs, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isatty } from 'node:tty'
import { InvalidTag, seal, unseal, ValueError } from './secret-unlock-crypto.mts'
import { exists, lock, markPending, readSecretFile, settlePending, stagedFiles, syncPath, unlinkIfPresent, unlocked, writeAtomic, writeStage } from './secret-unlock-files.mts'
import { exitLocked, harden, logNotice, matchesShadow, readPassword } from './secret-unlock-linux.mts'

const stageSeconds = 60
const maxPassword = 4096
const usage = 'usage: secret-unlock init|unlock|lock|rewrap|migrate LEGACY|unwrap-to OUT|wrap-into KEY OUT|discard ID|pam'

class Refused extends Error {}

class OSError extends Error {
  override name = 'OSError'
}

class TimeoutError extends Error {
  override name = 'TimeoutError'
}

class TimeoutExpired extends Error {
  override name = 'TimeoutExpired'
}

class CalledProcessError extends Error {
  override name = 'CalledProcessError'
}

class JSONDecodeError extends Error {
  override name = 'JSONDecodeError'
}

interface UnlockConfig {
  readonly user: string | null
  readonly sealedKeyFile: string
  readonly systemdCreds: string
  readonly systemdRun: string
  readonly systemctl: string
  readonly helper: string
  readonly libcrypt: string
}

interface Config {
  readonly keyFile: string
  readonly unlock: UnlockConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isConfig(value: unknown): value is Config {
  if (!isRecord(value) || typeof value['keyFile'] !== 'string') return false
  const unlock = value['unlock']
  return isRecord(unlock) && (typeof unlock['user'] === 'string' || unlock['user'] === null) &&
    typeof unlock['sealedKeyFile'] === 'string' && typeof unlock['systemdCreds'] === 'string' &&
    typeof unlock['systemdRun'] === 'string' && typeof unlock['systemctl'] === 'string' &&
    typeof unlock['helper'] === 'string' && typeof unlock['libcrypt'] === 'string'
}

async function loadConfig(path: string): Promise<Config> {
  const source = await fs.readFile(path, 'utf8')
  let config: unknown
  try {
    config = JSON.parse(source)
  } catch {
    throw new JSONDecodeError('invalid unlock configuration JSON')
  }
  if (!isConfig(config)) throw new ValueError('invalid unlock configuration')
  return config
}

function errorName(error: unknown): string {
  if (error instanceof Error) return 'syscall' in error ? 'OSError' : error.name
  return 'Error'
}

function unwrapFailure(error: unknown): boolean {
  return error instanceof InvalidTag || error instanceof ValueError || error instanceof CalledProcessError ||
    error instanceof TimeoutExpired || errorName(error) === 'OSError'
}

function timeLeft(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new TimeoutError('PAM timed out')
  return remaining
}

interface ChildOptions {
  readonly timeout: number
  readonly deadline: number
  readonly stdio: StdioOptions
  readonly input?: Buffer
}

interface ChildResult {
  readonly code: number | null
  readonly stdout: Buffer
}

async function runChild(executable: string, args: readonly string[], options: ChildOptions): Promise<ChildResult> {
  const remaining = timeLeft(options.deadline)
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: options.stdio })
    const chunks: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    child.stdin?.on('error', () => {
      // The exit status also covers providers that close stdin before reading the payload.
    })
    child.stdin?.end(options.input)

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdin?.destroy()
      child.stdout?.destroy()
      if (remaining <= options.timeout) {
        reject(new TimeoutError('PAM timed out'))
      } else {
        reject(new TimeoutExpired(`${basename(executable)} timed out`))
      }
    }, Math.min(options.timeout, remaining))

    child.once('error', (cause) => {
      clearTimeout(timer)
      reject(new OSError(`could not run ${basename(executable)}`, { cause }))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(chunks) })
    })
  })
}

function readInput(fd: number, mode: 'line' | 'all', timeout: number, prompt = ''): Buffer {
  const buffer = Buffer.alloc(maxPassword)
  try {
    // Infinite CLI deadlines use the native poll sentinel.
    const length = readPassword(fd, buffer, mode === 'line', Number.isFinite(timeout) ? timeout : -1, prompt)
    return buffer.subarray(0, length)
  } catch (error) {
    buffer.fill(0)
    throw error
  }
}

function prompt(label: string): Buffer {
  if (!isatty(0)) return readInput(0, 'line', Infinity)
  const fd = openSync('/dev/tty', constants.O_RDWR)
  try {
    return readInput(fd, 'line', Infinity, `${label}: `)
  } finally {
    closeSync(fd)
  }
}

function equal(first: Buffer, second: Buffer): boolean {
  return first.length === second.length && timingSafeEqual(first, second)
}

function promptNew(user: string): Buffer {
  const first = prompt(`Login password for ${user}`)
  try {
    const second = prompt('Again')
    try {
      if (!equal(first, second)) throw new Refused('passwords differ')
      return first
    } finally {
      second.fill(0)
    }
  } catch (error) {
    first.fill(0)
    throw error
  }
}

async function loginId(parent: string | undefined): Promise<string> {
  if (parent === undefined || !/^\d+$/u.test(parent)) throw new ValueError('no PAM parent process')
  const stat = await fs.readFile(`/proc/${parent}/stat`, 'utf8')
  const start = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/u)[19]
  if (start === undefined) throw new ValueError('no PAM process start time')
  return `${parent}-${start}`
}

class Unlock {
  readonly #config: UnlockConfig
  readonly #keyFile: string
  readonly #sealed: string
  readonly #pending: string
  readonly #stages: string
  readonly #deadline: number

  constructor(config: Config, deadline: number) {
    this.#config = config.unlock
    this.#keyFile = config.keyFile
    this.#sealed = config.unlock.sealedKeyFile
    this.#pending = join(dirname(this.#sealed), 'rewrap-pending')
    this.#stages = join(dirname(this.#keyFile), 'staged')
    this.#deadline = deadline
  }

  #matchesShadow(user: string, password: Buffer): boolean {
    const remaining = timeLeft(this.#deadline)
    return matchesShadow(user, this.#config.libcrypt, password, Number.isFinite(remaining) ? remaining : -1)
  }

  async #creds(verb: 'encrypt' | 'decrypt', input: Buffer): Promise<Buffer> {
    const args = [verb, '--name=secrets-age-key', '-', '-']
    if (verb === 'encrypt') args.splice(1, 0, '--with-key=host+tpm2')
    const { code, stdout } = await runChild(this.#config.systemdCreds, args, {
      input, deadline: this.#deadline, timeout: 60_000, stdio: ['pipe', 'pipe', 'ignore'],
    })
    if (code !== 0) throw new CalledProcessError(`systemd-creds ${verb} failed`)
    return stdout
  }

  async #unwrap(password: Buffer): Promise<Buffer> {
    const inner = await this.#creds('decrypt', await fs.readFile(this.#sealed))
    timeLeft(this.#deadline)
    return unseal(inner, password)
  }

  async #unwrapWith(password: Buffer): Promise<Buffer> {
    try {
      return await this.#unwrap(password)
    } catch (cause) {
      if (!unwrapFailure(cause)) throw cause
      throw new Refused('wrong password, or the key was sealed on another machine', { cause })
    }
  }

  async #rewrap(key: Buffer, password: Buffer, out: string): Promise<void> {
    const staged = await this.#creds('encrypt', seal(key, password))
    const check = unseal(await this.#creds('decrypt', staged), password)
    try {
      if (!equal(check, key)) throw new ValueError("the new wrap doesn't round-trip")
      timeLeft(this.#deadline)
    } finally {
      check.fill(0)
    }
    await writeAtomic(`${out}.new`, staged)
    await fs.rename(`${out}.new`, out)
    await syncPath(dirname(out), constants.O_DIRECTORY)
  }

  async #settlePending(user: string, password: Buffer): Promise<boolean> {
    return settlePending(this.#pending, () => this.#matchesShadow(user, password))
  }

  async #apply(): Promise<void> {
    await runChild(this.#config.systemctl, ['start', '--no-block', 'secrets-apply.service'], {
      deadline: this.#deadline, timeout: 30_000, stdio: 'inherit',
    })
  }

  async #scheduleDiscard(ident: string): Promise<boolean> {
    try {
      const { code } = await runChild(this.#config.systemdRun, [
        '--quiet', '--collect', `--on-active=${stageSeconds}`,
        `--unit=secrets-unstage-${ident}-${process.hrtime.bigint()}`,
        this.#config.helper, 'discard', ident,
      ], { deadline: this.#deadline, timeout: 10_000, stdio: 'ignore' })
      return code === 0
    } catch (error) {
      if (error instanceof OSError || error instanceof TimeoutExpired) return false
      throw error
    }
  }

  async #pamAuth(ident: string): Promise<void> {
    const password = readInput(0, 'all', timeLeft(this.#deadline))
    const staged = join(this.#stages, ident)
    let key: Buffer
    try {
      await unlinkIfPresent(staged)
      if (await unlocked(this.#keyFile) || password.length === 0) return
      try {
        key = await this.#unwrap(password)
      } catch (error) {
        if (unwrapFailure(error)) return
        throw error
      }
    } finally {
      password.fill(0)
    }

    try {
      if (!await this.#scheduleDiscard(ident)) {
        logNotice("couldn't schedule the staged key's discard; this login leaves the secrets locked")
        return
      }
      timeLeft(this.#deadline)
      await writeStage(staged, key)
    } finally {
      key.fill(0)
    }
  }

  async #pamSession(ident: string): Promise<void> {
    const staged = join(this.#stages, ident)
    if (!await exists(staged)) {
      if (!await unlocked(this.#keyFile)) {
        logNotice("login didn't unlock the secrets: the password or this machine doesn't match the wrapped key")
      }
      return
    }
    if (await unlocked(this.#keyFile)) {
      await fs.unlink(staged)
      return
    }
    timeLeft(this.#deadline)
    await fs.rename(staged, this.#keyFile)
    logNotice('secrets unlocked at login')
    await this.#apply()
  }

  async #pamPassword(user: string): Promise<void> {
    const password = readInput(0, 'all', timeLeft(this.#deadline))
    try {
      if (!this.#matchesShadow(user, password)) {
        logNotice('password change not confirmed in the shadow file; the key keeps its old wrap')
        return
      }
      await markPending(this.#pending)
      if (!await unlocked(this.#keyFile)) {
        logNotice("password changed while the secrets were locked; run 'secret rewrap' with the old password")
        return
      }

      const key = await readSecretFile(this.#keyFile)
      try {
        await this.#rewrap(key, password, this.#sealed)
      } catch (error) {
        logNotice(`rewrapping failed (${errorName(error)}); the key keeps its old wrap; run 'secret rewrap'`)
        return
      } finally {
        key.fill(0)
      }

      if (await this.#settlePending(user, password)) {
        logNotice('secrets key rewrapped with the new password')
      } else {
        logNotice("the password changed again while rewrapping; run 'secret rewrap'")
      }
    } finally {
      password.fill(0)
    }
  }

  async #pamBusy(kind: string | undefined, user: string): Promise<void> {
    if (kind !== 'password') {
      logNotice('another secret command held the key; this login left the secrets as they were')
      return
    }
    const password = readInput(0, 'all', timeLeft(this.#deadline))
    try {
      if (this.#matchesShadow(user, password)) {
        await markPending(this.#pending)
        logNotice("another secret command held the key; the key keeps its old wrap; run 'secret rewrap'")
      }
    } finally {
      password.fill(0)
    }
  }

  async pam(pamUser: string | undefined, kind: string | undefined, parent: string | undefined): Promise<void> {
    const user = this.#config.user
    if (user === null || pamUser !== user || !await exists(this.#sealed)) return
    const handle = await lock(this.#keyFile, 'nonblocking')
    if (!handle) {
      await this.#pamBusy(kind, user)
      return
    }
    try {
      for (const path of await stagedFiles(this.#stages)) {
        if (Date.now() - (await fs.stat(path)).mtimeMs > stageSeconds * 1000) await fs.unlink(path)
      }
      if (kind === 'auth') await this.#pamAuth(await loginId(parent))
      if (kind === 'open_session') await this.#pamSession(await loginId(parent))
      if (kind === 'password') await this.#pamPassword(user)
    } finally {
      await handle.close()
    }
  }

  async #wrapWith(key: Buffer, password: Buffer, out: string): Promise<void> {
    const user = this.#config.user
    if (user === null || !this.#matchesShadow(user, password)) {
      throw new Refused(`that isn't ${user}'s current login password`)
    }
    await this.#rewrap(key, password, out)
  }

  async #withLock(work: () => Promise<void>, ...secrets: readonly Buffer[]): Promise<void> {
    try {
      const handle = await lock(this.#keyFile, 'wait')
      if (!handle) throw new OSError('could not lock the key')
      try {
        await work()
      } finally {
        await handle.close()
      }
    } finally {
      for (const buffer of secrets) buffer.fill(0)
    }
  }

  #newPassword(): Buffer {
    return promptNew(String(this.#config.user))
  }

  async #init(): Promise<void> {
    const ensureNew = async () => {
      if (await exists(this.#sealed)) throw new Refused(`${this.#sealed} exists; use rewrap`)
    }
    await ensureNew()
    const password = this.#newPassword()
    await this.#withLock(async () => {
      await ensureNew()
      const key = await readSecretFile(this.#keyFile)
      try {
        await this.#wrapWith(key, password, this.#sealed)
      } finally {
        key.fill(0)
      }
    }, password)
  }

  async #unlock(): Promise<void> {
    if (await unlocked(this.#keyFile)) return
    const password = prompt('Login password')
    await this.#withLock(async () => {
      if (await unlocked(this.#keyFile)) return
      const key = await this.#unwrapWith(password)
      try {
        await writeAtomic(this.#keyFile, key)
      } finally {
        key.fill(0)
      }
    }, password)
  }

  async #rewrapCommand(): Promise<void> {
    const old = await unlocked(this.#keyFile) ? Buffer.alloc(0) : prompt('Old login password')
    let password: Buffer
    try {
      password = this.#newPassword()
    } catch (error) {
      old.fill(0)
      throw error
    }

    await this.#withLock(async () => {
      let key: Buffer
      if (await unlocked(this.#keyFile)) {
        key = await readSecretFile(this.#keyFile)
      } else if (old.length > 0) {
        key = await this.#unwrapWith(old)
      } else {
        throw new Refused('the secrets were locked meanwhile; run rewrap again')
      }
      try {
        await this.#wrapWith(key, password, this.#sealed)
        await writeAtomic(this.#keyFile, key)
      } finally {
        key.fill(0)
      }
      const user = this.#config.user
      if (user === null || !await this.#settlePending(user, password)) {
        throw new Refused('the password changed while rewrapping; run rewrap again with the new one')
      }
    }, old, password)
  }

  async #migrate(legacy: string): Promise<void> {
    const password = await exists(this.#sealed) ? prompt('Login password') : this.#newPassword()
    await this.#withLock(async () => {
      const key = await readSecretFile(legacy)
      try {
        if (await exists(this.#sealed)) {
          const held = await this.#unwrapWith(password)
          try {
            if (!equal(held, key)) throw new Refused(`${this.#sealed} holds a different key; ${legacy} is unchanged`)
          } finally {
            held.fill(0)
          }
          await syncPath(this.#sealed)
          await syncPath(dirname(this.#sealed), constants.O_DIRECTORY)
        } else {
          await this.#wrapWith(key, password, this.#sealed)
        }

        if (await unlocked(this.#keyFile)) {
          const live = await readSecretFile(this.#keyFile)
          try {
            if (!equal(live, key)) throw new Refused('a different host key is unlocked')
          } finally {
            live.fill(0)
          }
        } else {
          await writeAtomic(this.#keyFile, key)
        }
      } finally {
        key.fill(0)
      }
    }, password)
  }

  async #wrapInto(input: string, output: string): Promise<void> {
    const password = this.#newPassword()
    await this.#withLock(async () => {
      const key = await readSecretFile(input)
      try {
        await this.#wrapWith(key, password, output)
      } finally {
        key.fill(0)
      }
    }, password)
  }

  async #unwrapTo(output: string): Promise<void> {
    const password = prompt('Login password')
    await this.#withLock(async () => {
      const key = await this.#unwrapWith(password)
      try {
        await writeAtomic(output, key)
      } finally {
        key.fill(0)
      }
    }, password)
  }

  async command(args: readonly string[]): Promise<void> {
    const [name, first, second] = args
    switch (name) {
      case 'init': return this.#init()
      case 'unlock': return this.#unlock()
      case 'rewrap': return this.#rewrapCommand()
      case 'lock':
        return this.#withLock(async () => {
          for (const path of [this.#keyFile, ...await stagedFiles(this.#stages)]) await unlinkIfPresent(path)
        })
      case 'wrap-into':
        if (args.length === 3 && first !== undefined && second !== undefined) return this.#wrapInto(first, second)
        break
      case 'migrate':
        if (args.length === 2 && first !== undefined) return this.#migrate(first)
        break
      case 'unwrap-to':
        if (args.length === 2 && first !== undefined) return this.#unwrapTo(first)
        break
      case 'discard':
        if (args.length === 2 && first !== undefined) {
          const ident = basename(first)
          return this.#withLock(async () => {
            for (const path of await stagedFiles(this.#stages)) {
              if (basename(path).split('.')[0] === ident) await fs.unlink(path)
            }
          })
        }
        break
      case undefined:
      default:
        throw new Refused(usage)
    }
    throw new Refused(usage)
  }
}

const args = process.argv.slice(2)
const pam = args[0] === 'pam'
const deadline = pam ? performance.now() + 30_000 : Infinity
let status = 0

try {
  harden()
  const helper = new Unlock(await loadConfig(process.env['SECRETS_CONFIG'] ?? '/etc/secrets/config.json'), deadline)
  if (pam) {
    await helper.pam(process.env['PAM_USER'], process.env['PAM_TYPE'], process.env['SECRET_UNLOCK_PAM_PARENT'])
  } else {
    await helper.command(args)
  }
} catch (error) {
  if (pam) {
    logNotice(`secret-unlock failed: ${errorName(error)}`)
  } else {
    const message = error instanceof Refused ? error.message : `${errorName(error)}: ${error instanceof Error ? error.message : 'failed'}`
    writeSync(2, `secret-unlock: ${message}\n`)
    status = 1
  }
}
exitLocked(status)
