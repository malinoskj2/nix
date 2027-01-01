import { readFileSync } from 'node:fs'
import { compareNames } from './policy.ts'

const groups = new Map<string, string[]>()
// Node 24.21+ overflows its buffer when readFileSync decodes a slowly written pipe itself (nodejs/node#66341).
const lines = readFileSync(0).toString('utf8').split(/\r\n?|\n/)
const start = lines.findIndex(line => line.startsWith('Lint groups loaded by this crate:'))
if (start !== -1) {
  for (const line of lines.slice(start + 1)) {
    const [, group, listed] = /^\s+clippy::(\S+)\s+(clippy::.*)$/.exec(line) ?? []
    if (group === undefined || listed === undefined) continue
    const names = listed.split(',').map(name => name.trim().replace(/^clippy::/, '').replaceAll('-', '_'))
    groups.set(group.replaceAll('-', '_'), names.filter(Boolean).sort(compareNames))
  }
}
const sorted = [...groups].sort(([first], [second]) => compareNames(first, second))
process.stdout.write(JSON.stringify(Object.fromEntries(sorted), null, 1))
