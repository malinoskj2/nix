import { join, relative, resolve } from 'node:path'
import type { CargoMetadata } from './cargo.ts'
import { isRegularFile } from './data.ts'
import { ConfigError, equalToml, loadToml } from './toml.ts'
import type { TomlTable, TomlValue } from './toml.ts'

interface Setting {
  level: string
  priority: bigint
}

export type Settings = ReadonlyMap<string, Setting>

export interface Override {
  lint: string
  ours: string | null
  project: string
  sources: string[]
  mixed: boolean
}

export interface Member {
  name: string
  settings: Settings
}

const levelOptions = new Map([
  ['allow', '-A'],
  ['expect', '-A'],
  ['warn', '-W'],
  ['deny', '-D'],
  ['forbid', '-F'],
])
const listKeys = new Set(['disallowed-methods', 'disallowed-types', 'disallowed-macros'])

export function compareNames(first: string, second: string): number {
  // UTF-8 byte order matches Python's Unicode code point order for valid paths and names.
  return Buffer.compare(Buffer.from(first), Buffer.from(second))
}

function subtable(parent: TomlTable, key: string): TomlTable {
  const value = parent.get(key)
  return value instanceof Map ? value : new Map<string, TomlValue>()
}

function parseSettings(lints: TomlTable): Settings {
  const settings = new Map<string, Setting>()
  for (const tool of ['rust', 'clippy', 'rustdoc']) {
    for (const [lint, value] of subtable(lints, tool)) {
      const details = value instanceof Map ? value : undefined
      const level = typeof value === 'string' ? value : details?.get('level') ?? 'warn'
      const priority = details?.get('priority') ?? 0n
      if (typeof level !== 'string' || typeof priority !== 'bigint') {
        throw new TypeError(`Invalid level or priority for ${tool}::${lint}`)
      }
      settings.set(tool === 'rust' ? lint : `${tool}::${lint}`, { level, priority })
    }
  }
  return settings
}

export function ourSettings(data: string): Settings {
  const config = loadToml(join(data, 'lints.toml'))
  return parseSettings(subtable(subtable(config, 'workspace'), 'lints'))
}

export function workspaceMembers(metadata: CargoMetadata): Map<string, Member> {
  const root = metadata.workspace_root
  const manifest = join(root, 'Cargo.toml')
  const workspace = isRegularFile(manifest) ? subtable(loadToml(manifest), 'workspace') : new Map<string, TomlValue>()
  const inherited = parseSettings(subtable(workspace, 'lints'))
  const members = new Map<string, Member>()
  const selected = new Set(metadata.workspace_members)

  for (const pkg of metadata.packages) {
    if (!selected.has(pkg.id)) continue
    const lints = subtable(loadToml(pkg.manifest_path), 'lints')
    const label = insideWorkspace(root, pkg.manifest_path) ?? pkg.manifest_path
    const settings = lints.get('workspace') === true ? inherited : parseSettings(lints)
    members.set(label, { name: pkg.name, settings })
  }
  return members
}

export function insideWorkspace(root: string, path: string): string | undefined {
  const local = relative(root, path)
  return local === '..' || local.startsWith('../') ? undefined : local || '.'
}

function memberFlags(ours: Settings, project: Settings): string[] {
  const defaults = [...ours].filter(([lint]) => !project.has(lint))
    .map(([lint, setting]): [string, Setting] => [
      lint, { ...setting, level: setting.level === 'allow' ? 'allow' : 'warn' },
    ])
  const replay = [...project].sort(([first], [second]) => compareNames(first, second))
  const byPriority = ([, first]: [string, Setting], [, second]: [string, Setting]) =>
    Number(first.priority - second.priority)
  const ordered = [...defaults.sort(byPriority), ...replay.sort(byPriority)]

  // Groups come first so individual levels take precedence on both sides.
  const groups = ordered.filter(([, setting]) => setting.priority < 0n)
  const individuals = ordered.filter(([, setting]) => setting.priority >= 0n)
  return [...groups, ...individuals].flatMap(([lint, setting]) => [
    levelOptions.get(setting.level) ?? '-W', lint,
  ])
}

export function mergeLevels(ours: Settings, members: ReadonlyMap<string, Member>): {
  flags: Map<string, string[]>
  overrides: Override[]
} {
  const flags = new Map<string, string[]>()
  const configured = new Map<string, Map<string, string[]>>()
  for (const [label, { settings }] of members) {
    flags.set(label, memberFlags(ours, settings))
    for (const [lint, { level }] of settings) {
      const byLevel = configured.get(lint) ?? new Map<string, string[]>()
      const sources = byLevel.get(level) ?? []
      sources.push(label)
      byLevel.set(level, sources)
      configured.set(lint, byLevel)
    }
  }

  const overrides: Override[] = []
  for (const [lint, byLevel] of [...configured].sort(([first], [second]) => compareNames(first, second))) {
    const policy = ours.get(lint)?.level ?? null
    for (const [level, sources] of [...byLevel].sort(([first], [second]) => compareNames(first, second))) {
      const mixed = byLevel.size > 1 || sources.length < members.size
      const differs = policy === null ? level === 'allow' || level === 'expect' : policy !== level
      if (differs || mixed) {
        overrides.push({ lint, ours: policy, project: level, sources: sources.sort(compareNames), mixed })
      }
    }
  }
  return { flags, overrides }
}

function clippyPaths(directory: string): string[] {
  return ['clippy.toml', '.clippy.toml'].map(name => join(directory, name))
}

interface DisallowedEntry {
  path: TomlValue
  value: TomlValue
}

function disallowedList(value: TomlValue, field: string): DisallowedEntry[] {
  if (!Array.isArray(value)) throw new ConfigError(`${field} must be an array`)
  return value.map((entry, index) => {
    const path = entry instanceof Map ? entry.get('path') : entry
    if (path === undefined || path instanceof Map || Array.isArray(path)) {
      throw new ConfigError(`${field}[${index}] must supply a scalar path`)
    }
    // Clippy validates scalar path types when its pass runs.
    return { path, value: entry }
  })
}

function readClippyConfig(path: string) {
  const config = loadToml(path)
  const disallowed = new Map<string, DisallowedEntry[]>()
  for (const [key, value] of config) {
    if (listKeys.has(key)) disallowed.set(key, disallowedList(value, `${path}: ${key}`))
  }
  return { config, disallowed }
}

function mergeDisallowed(original: DisallowedEntry[], project: DisallowedEntry[]): TomlValue[] {
  const retained = original.filter(entry => !project.some(other => equalToml(entry.path, other.path)))
  return [...retained, ...project].map(entry => entry.value)
}

export function mergeClippyConfig({ data, root, configDir = '' }: {
  data: string
  root: string
  configDir?: string | undefined
}): { config: TomlTable; notes: string[]; overrides: string[] } {
  const { config, disallowed } = readClippyConfig(join(data, 'clippy.toml'))
  const candidates = configDir === '' ? [root] : [configDir, root]
  const project = candidates.flatMap(clippyPaths).find(isRegularFile)
  if (project === undefined) return { config, notes: [], overrides: [] }

  const local = readClippyConfig(project)
  const overrides = []
  for (const [key, value] of local.config) {
    const entries = local.disallowed.get(key)
    if (entries) {
      config.set(key, mergeDisallowed(disallowed.get(key) ?? [], entries))
    } else {
      const original = config.get(key)
      if (original !== undefined && !equalToml(original, value)) overrides.push(key)
      config.set(key, value)
    }
  }
  return { config, notes: [`merged project clippy config ${project}`], overrides }
}

export function nestedClippyConfigs(metadata: CargoMetadata): string[] {
  const members = new Set(metadata.workspace_members)
  return metadata.packages.flatMap(pkg => {
    if (!members.has(pkg.id)) return []
    const directory = resolve(pkg.manifest_path, '..')
    return directory === metadata.workspace_root ? [] : clippyPaths(directory).filter(isRegularFile)
  })
}
