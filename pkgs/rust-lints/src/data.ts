import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { Groups } from './diagnostics.ts'

export function isRegularFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
  } catch (error) {
    if (error instanceof Error && 'code' in error &&
      (error.code === 'ENOTDIR' || error.code === 'EBADF' || error.code === 'ELOOP')) return false
    throw error
  }
}

export function dylintLints(data: string): Set<string> {
  return new Set(readFileSync(join(data, 'dylint-lints.txt'), 'utf8').split(/\s+/u).filter(Boolean))
}

export function libraryPath(data: string): string {
  const dir = join(data, 'lib')
  const library = readdirSync(dir).find(path => path.endsWith('.so') && path !== '.so')
  if (library === undefined) throw new Error(`No Dylint library in ${dir}`)
  return join(dir, library)
}

export function clippyGroups(data: string): Groups {
  const path = join(data, 'clippy-groups.json')
  if (!isRegularFile(path)) return new Map()

  const groups = z.record(z.string(), z.array(z.string())).parse(JSON.parse(readFileSync(path, 'utf8')))
  return new Map(Object.entries(groups).map(([group, lints]) => [
    `clippy::${group}`, new Set(lints.map(lint => `clippy::${lint}`)),
  ]))
}

export function buildEnv(data: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  const wrapper = env['RUSTC_WRAPPER']
  if (wrapper !== undefined && wrapper !== '' && basename(wrapper) !== 'rust-lints-rustc-wrapper') {
    env['RUST_LINTS_RUSTC_WRAPPER'] = wrapper
  }
  env['RUSTC_WRAPPER'] = join(data, 'rust-lints-rustc-wrapper')
  delete env['RUSTUP_TOOLCHAIN']
  return env
}
