import { readFileSync } from 'node:fs'
import { ParseError, parseTOML } from 'toml-eslint-parser'
import type { AST } from 'toml-eslint-parser'

type TomlDate =
  | { kind: 'offset-date-time'; text: string; utcMicroseconds: bigint }
  | { kind: 'local-date-time' | 'local-date' | 'local-time'; text: string }

export type TomlTable = Map<string, TomlValue>
export type TomlValue = string | number | bigint | boolean | TomlDate | TomlTable | TomlValue[]

export class ConfigError extends Error {}

class TomlSourceError extends Error {
  readonly offset: number

  constructor(message: string, offset: number) {
    super(message)
    this.offset = offset
  }
}

function sourceLocation(document: string, offset: number): string {
  const lines = document.slice(0, offset).split('\n')
  const column = Array.from(lines.at(-1) ?? '').length + 1
  return `${lines.length}:${column}`
}

function leapSecondOffset(node: AST.TOMLDateTimeValue): number {
  // tomllib recognizes an integer or date prefix before reporting the remaining token.
  const { kind, datetime, range } = node
  if (kind === 'local-time') return range[0] + (datetime.startsWith('0') ? 1 : 2)
  return range[0] + (datetime.charAt(10) === ' ' ? 11 : 10)
}

function dateValue(node: AST.TOMLDateTimeValue): TomlDate {
  const { kind, datetime } = node
  const time = kind === 'local-time' ? datetime : datetime.slice(11)
  if (kind !== 'local-time' && datetime.startsWith('0000-')) {
    throw new TomlSourceError(`invalid date or time ${datetime}`, node.range[0])
  }
  if (time.startsWith('60', 6)) {
    throw new TomlSourceError(`invalid date or time ${datetime}`, leapSecondOffset(node))
  }

  const fraction = /\.(\d+)/.exec(datetime)?.[1] ?? ''
  const micros = fraction.slice(0, 6).padEnd(6, '0')
  const text = datetime.replace(/t/i, ' ')
    .replace(/\.\d+/, micros === '000000' ? '' : `.${micros}`)
    .replace(/z$|-00:00$/i, '+00:00')

  if (kind !== 'offset-date-time') return { kind, text }
  // The parsed Date supplies UTC milliseconds. The token supplies the remaining precision.
  const utcMicroseconds = BigInt(node.value.getTime()) * 1_000n + BigInt(micros.slice(3))
  return { kind, text, utcMicroseconds }
}

function childTable(parent: TomlTable, name: string, index?: number): TomlTable {
  const existing = parent.get(name)
  if (index === undefined) {
    const table = existing ?? new Map<string, TomlValue>()
    if (!(table instanceof Map)) throw new TypeError(`Expected TOML table at ${name}`)
    parent.set(name, table)
    return table
  }

  const list = existing ?? []
  if (!Array.isArray(list)) throw new TypeError(`Expected TOML table array at ${name}`)
  const table = list[index] ?? new Map<string, TomlValue>()
  if (!(table instanceof Map)) throw new TypeError(`Expected TOML table at ${name}[${index}]`)
  list[index] = table
  parent.set(name, list)
  return table
}

function tableAt(root: TomlTable, path: readonly (string | number)[]): TomlTable {
  let table = root
  for (const [index, name] of path.entries()) {
    if (typeof name === 'number') continue
    const next = path[index + 1]
    table = childTable(table, name, typeof next === 'number' ? next : undefined)
  }
  return table
}

function addField(table: TomlTable, field: AST.TOMLKeyValue): void {
  const path = field.key.keys.map(part => part.type === 'TOMLBare' ? part.name : part.value)
  const name = path.pop()
  if (name === undefined) throw new Error('Missing TOML key')
  tableAt(table, path).set(name, readValue(field.value))
}

function readValue(node: AST.TOMLContentNode): TomlValue {
  if (node.type === 'TOMLArray') return node.elements.map(readValue)
  if (node.type === 'TOMLInlineTable') {
    const table: TomlTable = new Map()
    for (const field of node.body) addField(table, field)
    return table
  }
  switch (node.kind) {
    case 'integer': return node.bigint
    case 'float':
    case 'string':
    case 'boolean': return node.value
    case 'offset-date-time':
    case 'local-date-time':
    case 'local-date':
    case 'local-time': return dateValue(node)
  }
}

function readTable(document: string): TomlTable {
  const [top] = parseTOML(document, { tomlVersion: '1.0' }).body
  const root: TomlTable = new Map()
  for (const node of top.body) {
    if (node.type === 'TOMLKeyValue') {
      addField(root, node)
    } else {
      const table = tableAt(root, node.resolvedKey)
      for (const field of node.body) addField(table, field)
    }
  }
  return root
}

const continuationBounds = new Map<number, readonly [number, number]>([
  [0xe0, [0xa0, 0xbf]],
  [0xed, [0x80, 0x9f]],
  [0xf0, [0x90, 0xbf]],
  [0xf4, [0x80, 0x8f]],
])

function utf8ContinuationError(bytes: Buffer, offset: number, lead: number, width: number): string | undefined {
  for (let index = 1; index < width; index++) {
    const byte = bytes[offset + index]
    if (byte === undefined) return 'unexpected end of data'
    const bounds = index === 1 ? continuationBounds.get(lead) : undefined
    if (byte < (bounds?.[0] ?? 0x80) || byte > (bounds?.[1] ?? 0xbf)) return 'invalid continuation byte'
  }
  return undefined
}

function utf8Error(bytes: Buffer): { offset: number; reason: string } {
  let offset = 0
  while (offset < bytes.length) {
    const lead = bytes.readUInt8(offset)
    if (lead < 0x80) {
      offset += 1
      continue
    }
    if (lead < 0xc2 || lead > 0xf4) return { offset, reason: 'invalid start byte' }
    const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    const reason = utf8ContinuationError(bytes, offset, lead, width)
    if (reason !== undefined) return { offset, reason }
    offset += width
  }
  throw new Error('Expected an invalid UTF-8 sequence')
}

function decodeToml(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    const { offset, reason } = utf8Error(bytes)
    const byte = bytes.readUInt8(offset).toString(16).padStart(2, '0')
    throw new ConfigError(`invalid UTF-8 at byte offset ${offset} (0x${byte}): ${reason}`, { cause: error })
  }
}

export function loadToml(path: string): TomlTable {
  let document = ''
  try {
    document = decodeToml(readFileSync(path)).replaceAll('\r\n', '\n')
    const bareCr = document.indexOf('\r')
    if (bareCr !== -1) throw new TomlSourceError('bare carriage return in TOML', bareCr)
    return readTable(document)
  } catch (error) {
    if (error instanceof TomlSourceError) {
      const location = sourceLocation(document, error.offset)
      throw new ConfigError(`${path}:${location}: ${error.message}`, { cause: error })
    }
    if (error instanceof ParseError) {
      throw new ConfigError(`${path}:${error.lineNumber}:${error.column}: ${error.message}`, { cause: error })
    }
    if (error instanceof ConfigError) throw new ConfigError(`${path}: ${error.message}`, { cause: error })
    throw error
  }
}

function isDate(value: TomlValue): value is TomlDate {
  return typeof value === 'object' && !Array.isArray(value) && !(value instanceof Map)
}

function isNumeric(value: TomlValue): value is number | bigint | boolean {
  return typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean'
}

function numericValue(value: number | bigint | boolean): number | bigint {
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value))) return BigInt(value)
  return value
}

export function equalToml(first: TomlValue, second: TomlValue | undefined): boolean {
  if (second === undefined) return false
  if (isNumeric(first) && isNumeric(second)) return numericValue(first) === numericValue(second)
  if (isDate(first) && isDate(second)) {
    if (first.kind === 'offset-date-time' && second.kind === 'offset-date-time') {
      return first.utcMicroseconds === second.utcMicroseconds
    }
    return first.kind === second.kind && first.text === second.text
  }
  if (first instanceof Map && second instanceof Map) {
    return first.size === second.size && [...first].every(([key, value]) => equalToml(value, second.get(key)))
  }
  if (Array.isArray(first) && Array.isArray(second)) {
    return first.length === second.length && first.every((item, index) => equalToml(item, second[index]))
  }
  return first === second
}

function quoted(value: string): string {
  return JSON.stringify(value).replaceAll('\\t', (_, offset: number, literal: string) => {
    // A literal backslash can precede the t in the encoded string.
    const preceding = /\\+$/.exec(literal.slice(0, offset))?.[0].length ?? 0
    return preceding % 2 === 0 ? '\t' : '\\t'
  }).replaceAll('\x7f', '\\u007f')
}

function key(name: string): string {
  return /^[\w-]+$/.test(name) ? name : quoted(name)
}

function float(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf'
  if (Object.is(value, -0)) return '-0.0'

  const abs = Math.abs(value)
  const digits = abs !== 0 && (abs < 1e-4 || abs >= 1e16)
    ? value.toExponential().replace(/e([+-])(\d)$/, 'e$10$2')
    : String(value)
  return /[.e]/.test(digits) ? digits : `${digits}.0`
}

function literal(value: TomlValue, depth = 0): string {
  if (typeof value === 'string') return quoted(value)
  if (typeof value === 'number') return float(value)
  if (isDate(value)) return value.text
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const entries = value.map(item => `${'    '.repeat(depth + 1)}${literal(item, depth + 1)},\n`)
    return `[\n${entries.join('')}${'    '.repeat(depth)}]`
  }
  if (value instanceof Map) {
    const entries = [...value].map(([name, entry]) => `${key(name)} = ${literal(entry)}`)
    return entries.length ? `{ ${entries.join(', ')} }` : '{}'
  }
  return String(value)
}

function needsTableHeaders(value: TomlValue): value is TomlTable[] {
  return Array.isArray(value) && value.every(entry => entry instanceof Map) && value.some(entry => {
    const rendered = literal(entry)
    return Array.from(rendered).length + 5 > 100 || rendered.includes('\n')
  })
}

// Keep the generated config's table and array layout stable for existing callers.
export function renderToml(config: TomlTable, path = '', kind: 'table' | 'array' = 'table'): string {
  const fields: string[] = []
  const sections: string[] = []
  for (const [name, value] of config) {
    const section = path ? `${path}.${key(name)}` : key(name)
    if (value instanceof Map) {
      sections.push(renderToml(value, section))
    } else if (needsTableHeaders(value)) {
      for (const entry of value) sections.push(renderToml(entry, section, 'array'))
    } else {
      fields.push(`${key(name)} = ${literal(value)}\n`)
    }
  }

  if (kind === 'array') fields.unshift(`[[${path}]]\n`)
  else if (path && (fields.length || !sections.length)) fields.unshift(`[${path}]\n`)
  return [fields.join(''), ...sections].filter(Boolean).join('\n')
}
