import { createRequire } from 'node:module'

interface Linux {
  harden: () => void
  exitLocked: (status: number) => never
  publishStage: (directory: string, path: string, key: Buffer) => void
  acquireLock: (fd: number, wait: boolean) => boolean
  // eslint-disable-next-line max-params -- Keep the native call's descriptor, buffer and terminal mode explicit.
  readPassword: (fd: number, buffer: Buffer, untilNewline: boolean, timeout: number, prompt: string) => number
  matchesShadow: (user: string, libcrypt: string, password: Buffer, timeout: number) => boolean
  logNotice: (message: string) => void
}

function isLinuxBinding(value: unknown): value is Linux {
  const methods = ['harden', 'exitLocked', 'publishStage', 'acquireLock', 'readPassword', 'matchesShadow', 'logNotice'] as const satisfies readonly (keyof Linux)[]
  return typeof value === 'object' && value !== null &&
    methods.every((method) => typeof Reflect.get(value, method) === 'function')
}

const native: unknown = createRequire(import.meta.url)('./secret-unlock-linux.node')
if (!isLinuxBinding(native)) throw new Error('invalid secret-unlock Linux binding')

export const { harden, exitLocked, publishStage, readPassword, matchesShadow, logNotice } = native
const { acquireLock } = native

export function lockFile(fd: number, mode: 'wait' | 'nonblocking'): boolean {
  return acquireLock(fd, mode === 'wait')
}
