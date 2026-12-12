import { statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'

import { fingerprint, isPackaged, isStandalone, repoFolder } from './catalog.ts'
import type { Catalog, Entry, ModelFile, Retained } from './catalog.ts'
import { extrasPath, sourcePath } from './sources.ts'

export type Reference =
  | { readonly kind: 'alias'; readonly alias: string }
  | { readonly kind: 'hub'; readonly repository: string; readonly revision?: string; readonly paths: readonly string[] }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'torchvision'; readonly arch: string; readonly tag: string }
  | { readonly kind: 'torch-hub'; readonly repository: string; readonly model?: string }

export type Status = 'ready' | 'pending' | 'failed' | 'disabled' | 'missing'

export interface RunnerSource {
  readonly repository: string
  readonly revision: string
  readonly path: string
  readonly status: 'ready' | 'pending'
}

export interface AliasStatus {
  readonly alias: string
  readonly status: Exclude<Status, 'missing'>
  readonly reason?: string
  readonly usage?: string
  readonly runnerSources?: readonly RunnerSource[]
}

export interface Source {
  readonly file: string
  readonly line: number
}

export interface Result {
  readonly reference: string
  readonly kind: Reference['kind']
  readonly status: Status
  readonly aliases: readonly AliasStatus[]
  readonly note?: string
  readonly sources: readonly Source[]
}

export const readinessReport = z.object({
  catalogFingerprint: z.string().optional(),
  complete: z.boolean(),
  entries: z.record(z.string(), z.object({
    status: z.string(),
    reason: z.string().optional(),
    files: z.array(z.object({ target: z.string(), path: z.string().optional() }).loose()).optional(),
  }).loose()),
  sources: z.record(z.string(), z.object({ revision: z.string(), status: z.string() }).loose()).optional(),
}).loose()
export type Readiness = z.infer<typeof readinessReport>

interface Resolution {
  readonly aliases: readonly string[]
  readonly note?: string
}

export interface Catalogs {
  readonly deployed: Catalog
  readonly readiness?: Readiness
  readonly retained?: Retained
  readonly source?: Catalog
  readonly root?: string
}

const repositoryPattern = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/u
const commitPattern = /^[a-f0-9]{40}$/u
const fileExtension = /\.(?:pt|pth|bin|safetensors|ckpt|json|ya?ml|txt|png|jpe?g|py|onnx|npz|npy|mp4|gguf|pkl|tar|zip|gz|md|csv)$/iu
const hubHosts = new Set(['huggingface.co', 'www.huggingface.co', 'hf.co'])
const rank: Record<AliasStatus['status'], number> = { ready: 0, pending: 1, failed: 2, disabled: 3 }

export function looksLikeRepository(value: string): boolean {
  return repositoryPattern.test(value) && !fileExtension.test(value) && !value.split('/').some((part) => /^\.+$/u.test(part))
}

export function torchvisionAlias(arch: string, tag: string): string {
  return `torchvision-${arch}-${tag.toLowerCase().replaceAll('_', '-')}`
}

function hubFromUrl(url: URL): Reference | undefined {
  if (!hubHosts.has(url.hostname)) return undefined
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  const [owner, name, action, revision, ...rest] = parts
  if (owner === undefined || name === undefined || ['datasets', 'spaces'].includes(owner)) return undefined
  const repository = `${owner}/${name}`
  if (action === undefined) return { kind: 'hub', repository, paths: [] }
  if (!['resolve', 'blob', 'tree'].includes(action) || revision === undefined) return undefined
  return {
    kind: 'hub',
    repository,
    ...(revision === 'main' ? {} : { revision }),
    paths: rest.length ? [rest.join('/')] : [],
  }
}

export function parseReference(text: string, aliases: ReadonlySet<string>): Reference {
  const value = text.trim()
  const torchvision = /^torchvision:(\w+)(?:\.(\w+))?$/u.exec(value) ?? /^(\w+?)_Weights\.(\w+)$/u.exec(value)
  if (torchvision?.[1] !== undefined) {
    return { kind: 'torchvision', arch: torchvision[1].toLowerCase(), tag: (torchvision[2] ?? 'DEFAULT').toUpperCase() }
  }
  const torchHub = /^torch-hub:([\w.-]+\/[\w.-]+(?::[\w./-]+)?)(?:\/\/(\w+))?$/u.exec(value)
  if (torchHub?.[1] !== undefined) {
    return { kind: 'torch-hub', repository: torchHub[1], ...(torchHub[2] === undefined ? {} : { model: torchHub[2] }) }
  }
  if (/^https?:\/\//u.test(value)) {
    const url = new URL(value)
    return hubFromUrl(url) ?? { kind: 'url', url: url.href }
  }
  if (aliases.has(value)) return { kind: 'alias', alias: value }
  const hub = /^(?:hf:)?([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)(?:@([\w.-]+))?(?:[/:](.+))?$/u.exec(value)
  if (hub?.[1] !== undefined && (value.startsWith('hf:') || looksLikeRepository(hub[1]))) {
    return {
      kind: 'hub',
      repository: hub[1],
      ...(hub[2] === undefined || hub[2] === 'main' ? {} : { revision: hub[2] }),
      paths: hub[3] === undefined ? [] : [hub[3].replace(/\/+$/u, '')],
    }
  }
  return { kind: 'alias', alias: value }
}

export function referenceKey(reference: Reference): string {
  switch (reference.kind) {
    case 'alias': return reference.alias
    case 'url': return reference.url
    case 'torchvision': return `torchvision:${reference.arch}.${reference.tag}`
    case 'torch-hub': return `torch-hub:${reference.repository}${reference.model === undefined ? '' : `//${reference.model}`}`
    case 'hub': {
      const revision = reference.revision === undefined ? '' : `@${reference.revision}`
      const paths = reference.paths.length ? `:${reference.paths.join(',')}` : ''
      return `hf:${reference.repository}${revision}${paths}`
    }
  }
}

function allEntries(catalogs: Catalogs): Map<string, Entry> {
  const entries = new Map<string, Entry>()
  for (const catalog of [catalogs.deployed, catalogs.retained, catalogs.source]) {
    for (const [alias, entry] of Object.entries(catalog?.entries ?? {})) {
      if (!entries.has(alias)) entries.set(alias, entry)
    }
  }
  return entries
}

export function knownAliases(catalogs: Catalogs): ReadonlySet<string> {
  return new Set(allEntries(catalogs).keys())
}

function recordedAt(recorded: string, relative: string): boolean {
  return recorded === relative || recorded.endsWith(`/${relative}`)
}

function fileCurrent(file: ModelFile, recorded: string | undefined): boolean {
  if (recorded === undefined) return false
  if (isPackaged(file)) {
    return recorded === file.storePath || recordedAt(recorded, join('files', fingerprint(file.storePath), basename(file.storePath)))
  }
  if (isStandalone(file)) return recordedAt(recorded, join('files', file.sha256, file.path))
  return recordedAt(recorded, join('huggingface', repoFolder(file), 'snapshots', file.revision, file.path))
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
  } catch {
    return false
  }
}

export class Preflight {
  readonly #catalogs: Catalogs
  readonly #entries: Map<string, Entry>
  readonly #current: boolean
  readonly #statuses = new Map<string, AliasStatus>()

  constructor(catalogs: Catalogs) {
    this.#catalogs = catalogs
    this.#entries = allEntries(catalogs)
    this.#current = catalogs.readiness?.catalogFingerprint === fingerprint(catalogs.deployed)
  }

  get readinessCurrent(): boolean {
    return this.#current
  }

  aliasStatus(alias: string): AliasStatus | undefined {
    const known = this.#statuses.get(alias)
    if (known) return known
    this.#statuses.set(alias, { alias, status: 'pending', reason: 'dependency cycle' })
    const status = this.#evaluate(alias)
    if (status) this.#statuses.set(alias, status)
    else this.#statuses.delete(alias)
    return status
  }

  #evaluate(alias: string): AliasStatus | undefined {
    const entry = this.#catalogs.deployed.entries[alias]
    return entry === undefined ? this.#undeployed(alias) : this.#deployed(alias, entry)
  }

  #undeployed(alias: string): AliasStatus | undefined {
    const { retained, source } = this.#catalogs
    if (retained?.entries[alias] !== undefined || source?.entries[alias]?.enabled === false) {
      return { alias, status: 'disabled', reason: 'disabled in the catalog' }
    }
    if (source?.entries[alias] !== undefined) {
      return { alias, status: 'pending', reason: 'in the Nix repository catalog but not deployed; needs a switch' }
    }
    return undefined
  }

  #deployed(alias: string, entry: Entry): AliasStatus {
    const { readiness } = this.#catalogs
    if (readiness === undefined) return { alias, status: 'pending', reason: 'no readiness report yet; host sync has not run' }
    const item = Object.hasOwn(readiness.entries, alias) ? readiness.entries[alias] : undefined
    if (this.#current) {
      if (item === undefined || item.status === 'pending') return { alias, status: 'pending', reason: 'waiting for host sync' }
      if (item.status === 'ready') return { alias, status: 'ready' }
      return { alias, status: 'failed', reason: `${item.status}${item.reason === undefined ? '' : `: ${item.reason}`}` }
    }
    const recorded = new Map((item?.files ?? []).map((file) => [file.target, file.path]))
    const filesCurrent = entry.files.every((file) => fileCurrent(file, recorded.get(file.target)))
    const dependenciesReady = (entry.dependencies ?? []).every((dep) => this.aliasStatus(dep)?.status === 'ready')
    if (item?.status === 'ready' && filesCurrent && dependenciesReady) return { alias, status: 'ready' }
    return { alias, status: 'pending', reason: 'catalog changed since the last host sync' }
  }

  #matching(predicate: (file: ModelFile) => boolean): string[] {
    return [...this.#entries].filter(([, entry]) => entry.files.some(predicate)).map(([alias]) => alias)
  }

  #resolve(reference: Reference): Resolution {
    switch (reference.kind) {
      case 'alias':
        return this.#entries.has(reference.alias) ? { aliases: [reference.alias] } : { aliases: [], note: 'unknown alias' }
      case 'url':
        return this.#resolveUrl(reference.url)
      case 'torchvision':
        return this.#resolveTorchvision(reference.arch, reference.tag)
      case 'torch-hub':
        return { aliases: [], note: 'torch.hub.load fetches code from GitHub and weights at run time; catalog the weight files it downloads' }
      case 'hub':
        return this.#resolveHub(reference)
    }
  }

  #resolveUrl(url: string): Resolution {
    const exact = this.#matching((file) => file.url === url)
    if (exact.length) return { aliases: exact }
    const name = basename(new URL(url).pathname)
    const byName = this.#matching((file) => typeof file.url === 'string' && basename(new URL(file.url).pathname) === name)
    return byName.length
      ? { aliases: byName, note: 'matched by file name; check the catalogued URL' }
      : { aliases: [], note: 'URL not in the catalog' }
  }

  #resolveTorchvision(arch: string, tag: string): Resolution {
    const alias = torchvisionAlias(arch, tag)
    if (tag !== 'DEFAULT' && this.#entries.has(alias)) return { aliases: [alias] }
    const candidates = this.#matching((file) => {
      if (typeof file.url !== 'string') return false
      const url = new URL(file.url)
      return url.hostname === 'download.pytorch.org' && basename(url.pathname).startsWith(`${arch}-`)
    })
    const unproven = candidates.length ? `; ${candidates.join(', ')} holds ${arch} weights of an unproven tag` : ''
    return {
      aliases: [],
      note: tag === 'DEFAULT'
        ? `DEFAULT depends on the torchvision version; name the concrete tag, catalogued as ${torchvisionAlias(arch, 'TAG')}${unproven}`
        : `not in the catalog; expected alias ${alias}${unproven}`,
    }
  }

  #resolveHub(reference: Extract<Reference, { kind: 'hub' }>): Resolution {
    const repository = reference.repository.toLowerCase()
    const sameRepository = (file: ModelFile): boolean =>
      typeof file.repository === 'string' && file.repository.toLowerCase() === repository
    const repositoryAliases = this.#matching(sameRepository)
    if (!repositoryAliases.length) return { aliases: [], note: 'repository not in the catalog' }
    const { revision } = reference
    if (revision !== undefined && !commitPattern.test(revision)) {
      return { aliases: [], note: `revision ${revision} is not a commit; the catalog pins commits, so name one` }
    }
    const matches = (file: ModelFile, path: string | undefined): boolean => sameRepository(file) &&
      (revision === undefined || file.revision === revision) &&
      (path === undefined || (typeof file.path === 'string' && (file.path === path || file.path.startsWith(`${path}/`))))
    const paths = reference.paths.length ? reference.paths : [undefined]
    const covered = repositoryAliases.filter((alias) =>
      paths.every((path) => this.#entries.get(alias)?.files.some((file) => matches(file, path)) ?? false))
    if (covered.length) return { aliases: covered }
    const wanted = [revision === undefined ? '' : `revision ${revision}`, reference.paths.join(', ')].filter(Boolean).join(' with ')
    const revisions = new Set(repositoryAliases.flatMap((alias) =>
      (this.#entries.get(alias)?.files ?? []).filter(sameRepository).map((file) => String(file.revision))))
    return {
      aliases: [],
      note: `repository catalogued as ${repositoryAliases.join(', ')} at ${[...revisions].join(', ')}, without ${wanted}`,
    }
  }

  #extras(alias: string): Pick<AliasStatus, 'usage' | 'runnerSources'> {
    const { deployed, readiness, root } = this.#catalogs
    const extras = deployed.entries[alias]?.extras
    if (extras === undefined || root === undefined) return {}
    const runnerSources = (extras.sources ?? []).flatMap((repository): RunnerSource[] => {
      const revision = deployed.runtimeSources?.[repository]
      if (revision === undefined) return []
      const synced = readiness?.sources?.[repository]
      const path = sourcePath(root, repository, revision)
      // Sync publishes a checkout by renaming it into place, so one that exists is complete.
      const published = isDirectory(path)
      return [{
        repository,
        revision,
        path,
        status: published || (synced?.revision === revision && synced.status === 'ready') ? 'ready' : 'pending',
      }]
    })
    return {
      ...(extras.usage === undefined ? {} : { usage: join(extrasPath(root, alias), 'USAGE.md') }),
      ...(runnerSources.length ? { runnerSources } : {}),
    }
  }

  check(reference: Reference, sources: readonly Source[] = []): Result {
    const { aliases, note } = this.#resolve(reference)
    const statuses = aliases
      .map((alias) => this.aliasStatus(alias))
      .filter((status): status is AliasStatus => status !== undefined)
      .map((status) => ({ ...status, ...this.#extras(status.alias) }))
      .sort((a, b) => rank[a.status] - rank[b.status] || a.alias.localeCompare(b.alias))
    const best = statuses[0]?.status ?? 'missing'
    return {
      reference: referenceKey(reference),
      kind: reference.kind,
      status: best,
      aliases: statuses,
      ...(note === undefined ? {} : { note }),
      sources,
    }
  }
}

export interface Unresolved {
  readonly file: string
  readonly line: number
  readonly call: string
}

export interface Report {
  readonly readiness: { readonly current: boolean; readonly complete: boolean } | undefined
  readonly results: readonly Result[]
  readonly unresolved: readonly Unresolved[]
}

const statusOrder: readonly Status[] = ['missing', 'disabled', 'failed', 'pending', 'ready']

export function summary(results: readonly Result[]): Record<Status, number> {
  const counts: Record<Status, number> = { ready: 0, pending: 0, failed: 0, disabled: 0, missing: 0 }
  for (const result of results) counts[result.status] += 1
  return counts
}

function request(result: Result): string {
  const where = result.sources.length ? ` (used at ${result.sources.slice(0, 3).map((s) => `${s.file}:${s.line}`).join(', ')})` : ''
  const aliases = result.aliases.map((a) => a.alias).join(', ')
  switch (result.status) {
    case 'missing': return `- catalog ${result.reference}${where}${result.note === undefined ? '' : `; ${result.note}`}`
    case 'disabled': return `- enable ${aliases} for ${result.reference}${where}`
    case 'failed': return `- fix ${aliases} for ${result.reference}: ${result.aliases[0]?.reason ?? 'sync failed'}`
    case 'pending':
    case 'ready': return `- deploy and sync ${aliases} for ${result.reference}: ${result.aliases[0]?.reason ?? 'pending'}`
  }
}

export function preflightPassed(report: Report): boolean {
  return report.unresolved.length === 0 && report.results.every((result) => result.status === 'ready')
}

function renderResult(result: Result): string[] {
  const aliases = result.aliases.map((a) => a.status === result.status ? a.alias : `${a.alias} (${a.status})`).join(', ')
  const reason = result.aliases[0]?.status === result.status ? result.aliases[0].reason : undefined
  const detail = [aliases, reason, result.note].filter((part) => part !== undefined && part !== '').join(' — ')
  return [
    `${result.status.toUpperCase().padEnd(9)}${result.reference.padEnd(56)} ${detail}`.trimEnd(),
    ...result.aliases.flatMap((alias) => [
      ...(alias.usage === undefined ? [] : [`         read before the job: ${alias.usage}`]),
      ...(alias.runnerSources ?? []).map((source) =>
        `         runner source ${source.repository}@${source.revision.slice(0, 12)}: ${source.path}${source.status === 'ready' ? '' : ' (not synced yet)'}`),
    ]),
    ...result.sources.slice(0, 3).map((source) => `         used at ${source.file}:${source.line}`),
    ...(result.sources.length > 3 ? [`         and ${result.sources.length - 3} more`] : []),
  ]
}

function renderUnresolved(unresolved: readonly Unresolved[], limit: number): string[] {
  if (!unresolved.length) return []
  return [
    '',
    `Model loads the scan could not resolve (${unresolved.length}); check them by hand:`,
    ...unresolved.slice(0, limit).map((item) => `  ${item.file}:${item.line}  ${item.call}`),
    ...(unresolved.length > limit ? [`  and ${unresolved.length - limit} more (see --json)`] : []),
  ]
}

export function renderText(report: Report, unresolvedLimit = 20): string {
  const lines: string[] = []
  if (report.readiness === undefined) lines.push('No readiness report yet; nothing catalogued counts as ready.')
  else if (!report.readiness.current) lines.push('Catalog changed since the last host sync; aliases whose files are unchanged still count as ready.')
  const sorted = [...report.results].sort((a, b) =>
    statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status) || a.reference.localeCompare(b.reference))
  lines.push(...sorted.flatMap(renderResult), ...renderUnresolved(report.unresolved, unresolvedLimit))
  const counts = summary(report.results)
  const totals = [...statusOrder.toReversed().map((status) => `${counts[status]} ${status}`), `${report.unresolved.length} unresolved`]
  lines.push('', totals.join(', '))
  if (report.unresolved.length) {
    lines.push('Not ready while loads are unresolved: check each by hand, then rerun with what it loads as references.')
  }
  const needed = sorted.filter((result) => result.status !== 'ready')
  if (needed.length) lines.push('', 'Ask Tohru in one request:', ...needed.map(request))
  return lines.join('\n')
}
