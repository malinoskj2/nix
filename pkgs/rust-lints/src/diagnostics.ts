import { isAbsolute, normalize, resolve } from 'node:path'
import type { Diagnostic } from './cargo.ts'
import { insideWorkspace } from './policy.ts'
import type { Settings } from './policy.ts'

export type Groups = ReadonlyMap<string, ReadonlySet<string>>

export interface Finding {
  lint: string
  tool: string
  level: 'warning' | 'error'
  policy: string | null
  message: string
  file: string | null
  line: number | null
  column: number | null
  rendered: string
}

interface Collected {
  findings: Finding[]
  errors: string[]
  accounted: boolean
}

function policyLevel(lint: string, ours: Settings, dylint: ReadonlySet<string>, groups: Groups): string | null {
  const policy = ours.get(lint)
  if (policy) return policy.level
  if (dylint.has(lint)) return 'warn'
  for (const [group, members] of groups) {
    const groupPolicy = ours.get(group)
    if (groupPolicy && members.has(lint)) return groupPolicy.level
  }
  return null
}

function lintTool(lint: string, dylint: ReadonlySet<string>): string {
  const separator = lint.indexOf('::')
  if (separator !== -1) return lint.slice(0, separator)
  return dylint.has(lint) ? 'dylint' : 'rust'
}

function diagnosticPath(path: string | null, root: string): { file: string | null; outside: boolean } {
  if (path === null || path === '') return { file: path, outside: false }
  const absolute = isAbsolute(path) ? normalize(path) : resolve(root, path)
  const local = insideWorkspace(root, absolute)
  return { file: local ?? absolute, outside: local === undefined }
}

function isCompilerError(lint: string, level: Finding['level']): boolean {
  return level === 'error' && /^E\p{Nd}+$/u.test(lint)
}

export function collect({ messages, root, ours, dylint, groups, seen }: {
  messages: readonly Diagnostic[]
  root: string
  ours: Settings
  dylint: ReadonlySet<string>
  groups: Groups
  seen: Set<string>
}): Collected {
  const findings: Finding[] = []
  const errors: string[] = []
  let accounted = false

  for (const { message } of messages) {
    const { level } = message
    if (message.message.endsWith('emitted')) continue
    const lint = message.code?.code ?? null
    const primary = message.spans.find(span => span.is_primary)
    const { file, outside } = diagnosticPath(primary?.file_name ?? null, root)
    if (outside && level === 'warning') continue

    const line = primary?.line_start ?? null
    const column = primary?.column_start ?? null
    const key = JSON.stringify([lint, file, line, column, message.message])
    if (level === 'error') accounted = true
    if (seen.has(key)) continue
    seen.add(key)

    const rendered = message.rendered ?? ''
    if (outside || lint === null || isCompilerError(lint, level)) {
      errors.push(rendered === '' ? message.message : rendered)
      continue
    }
    findings.push({
      lint,
      tool: lintTool(lint, dylint),
      level,
      policy: policyLevel(lint, ours, dylint, groups),
      message: message.message,
      file,
      line,
      column,
      rendered,
    })
  }
  return { findings, errors, accounted }
}
