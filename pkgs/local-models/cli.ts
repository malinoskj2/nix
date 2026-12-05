import { writeSync } from 'node:fs'
import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'

import { catalogSchema, fingerprint, retainedSchema, split } from './catalog.ts'
import type { Catalog, Retained } from './catalog.ts'
import { launch } from './launch.ts'
import { knownAliases, parseReference, Preflight, preflightPassed, readinessReport, referenceKey, renderText, summary } from './preflight.ts'
import type { Catalogs, Reference, Report, Source } from './preflight.ts'
import { checkPackDestination, publishPack } from './media-write.ts'
import { scanPython } from './scan.ts'
import { atomicJson, errorName, hasCode, readJson, statIfPresent, withLock } from './storage.ts'
import { Sync } from './sync.ts'
import { consumeRequests, ensureRequestDirectory, requestDirectory, sendRequest } from './staging.ts'
import { cacheModel, cacheTierName, evictIdle, probeModels, recordLoads, sandboxModels, sandboxStores } from './tier-cache.ts'
import type { SandboxStoreIdentities } from './tier-cache.ts'
import { stalledExit, Watch } from './transfer.ts'

const usage = `Usage: local-models {sync,import-only,request,status,validate,prune,split,run,probe,publish-pack,cache,preflight,stage,stage-requests}
  --root DIRECTORY       Model root (defaults to MODEL_ROOT)
  --catalog FILE         Override the deployed catalog
  --retained FILE        Override the retained entries
  --dry-run              List prune candidates without deleting them
  import-only            Import verified local files without downloads or pruning
  run ALIAS... -- CMD    Select and lease model paths under MODEL_LOAD_ROOT, printing read progress
  stage ALIAS...         Ask the host to copy models to the scratch SSD before a load
  stage-requests [--idle-days N]
                         Host service: copy requested models, then evict copies idle for N days
  cache ALIAS --tier scratch|install
                         Copy a ready model into the requested host cache and print its path
  split SOURCE OUTPUT    Generate consumer and retained catalogs
  preflight [REF...] [--scan PATH]... [--json] [--source-catalog FILE]
                         Report whether aliases, Hub repositories or files, URLs and
                         torchvision weights are catalogued and ready`

const commandSchema = z.enum([
  'sync', 'import-only', 'request', 'status', 'validate', 'prune', 'split', 'run', 'probe', 'publish-pack', 'cache',
  'sandbox-stores', 'preflight', 'stage', 'stage-requests',
])
const readinessSchema = z.object({
  catalogFingerprint: z.string().optional(),
  complete: z.boolean(),
  entries: z.record(z.string(), z.object({ status: z.string(), reason: z.string().optional() })),
})
const env = process.env
const log = (message: string): void => {
  console.error(message)
}
const print = (message: string): void => {
  process.stdout.write(`${message}\n`)
}

function milliseconds(value: string | undefined, fallback: number): number {
  const seconds = Number(value)
  return (value?.trim() ?? '') !== '' && Number.isFinite(seconds)
    ? Math.max(1, seconds) * 1000
    : fallback * 1000
}

async function credential(): Promise<string | undefined> {
  const directory = env['CREDENTIALS_DIRECTORY']
  if (directory === undefined || directory === '') return undefined
  let token: string
  try {
    token = (await readFile(join(directory, 'hf-token'), 'utf8')).trim()
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTDIR', 'EACCES')) throw error
    return undefined
  }
  if (!token || token === 'unconfigured') return undefined
  if (/^hf_[A-Za-z0-9]+$/u.test(token)) return token
  log('Invalid host HF credential format; public downloads continue without authentication')
  return undefined
}

async function load(
  catalogPath: string,
  retainedPath: string,
): Promise<{ catalog: Catalog; retained?: Retained }> {
  const catalog = catalogSchema.parse(await readJson(catalogPath))
  if (!Object.keys(catalog.entries).length) throw new Error('Catalog has no entries')
  if (!(await statIfPresent(retainedPath))) {
    log(`${retainedPath} is absent; pruning is disabled until it is deployed`)
    return { catalog }
  }
  const retained = retainedSchema.parse(await readJson(retainedPath))
  if ((retained.generation ?? '') === '' || retained.generation !== catalog.generation) {
    log(`${retainedPath} is from another deployment than the catalog; pruning is disabled until both match`)
    return { catalog }
  }
  return { catalog, retained }
}

async function status(root: string, catalogPath: string): Promise<number> {
  const path = join(root, 'readiness.json')
  if (!(await statIfPresent(path))) {
    print('No readiness report yet. Host: systemctl --user start local-models-sync.service')
    return 1
  }
  const report = readinessSchema.parse(await readJson(path))
  const catalog = catalogSchema.parse(await readJson(catalogPath))
  const current = report.catalogFingerprint === fingerprint(catalog)
  if (!current) print('Catalog changed since last sync; report below is from the previous deployment.')
  for (const alias of Object.keys(catalog.entries)) {
    const item = Object.hasOwn(report.entries, alias) ? report.entries[alias] : undefined
    print(`${alias.padEnd(32)} ${(item?.status ?? 'pending').padEnd(20)} ${item?.reason ?? ''}`)
  }
  print(`Report: ${path}`)
  return current && report.complete ? 0 : 1
}

interface Deployment {
  readonly root: string
  readonly catalogPath: string
  readonly retainedPath: string
}

async function readDeployment(deployment: Deployment, options: {
  readonly readCredential: boolean
}): Promise<{ sync: Sync; canPrune: boolean } | undefined> {
  const { root, catalogPath, retainedPath } = deployment
  try {
    const { catalog, retained } = await load(catalogPath, retainedPath)
    const sync = await Sync.create(catalog, retained, {
      root,
      log,
      hub: {
        endpoint: new URL(env['HF_ENDPOINT'] ?? 'https://huggingface.co'),
        token: options.readCredential ? await credential() : undefined,
        offline: /^(?:1|on|yes|true)$/iu.test(env['HF_HUB_OFFLINE'] ?? ''),
      },
      watch: new Watch({
        progressMs: milliseconds(env['LOCAL_MODELS_PROGRESS_SECONDS'], 300),
        stallMs: milliseconds(env['LOCAL_MODELS_STALL_SECONDS'], 900),
        onStall: () => {
          process.exit(stalledExit)
        },
        log: (message) => {
          writeSync(2, `${message}\n`)
        },
      }),
    })
    return { sync, canPrune: retained !== undefined }
  } catch (error) {
    const detail = !options.readCredential && error instanceof Error ? `: ${error.message}` : ''
    log(`Catalog unreadable or invalid (${errorName(error)}${detail}); nothing synchronized or pruned`)
    return undefined
  }
}

async function splitCatalog(args: string[]): Promise<number> {
  const [source, output, ...rest] = args
  if (source === undefined || output === undefined || rest.length > 0)
    throw new Error('split needs SOURCE and OUTPUT')
  const { consumer, retained } = split(catalogSchema.parse(await readJson(source)))
  await mkdir(output, { recursive: true })
  await atomicJson(join(output, 'catalog.json'), consumer)
  await atomicJson(join(output, 'retained.json'), retained)
  return 0
}

async function reconcileCommand(
  deployment: Deployment, command: 'validate' | 'sync' | 'prune' | 'import-only', mode: 'dry-run' | 'apply',
): Promise<number> {
  if (command === 'validate' || (command === 'prune' && mode === 'dry-run')) {
    const active = await readDeployment(deployment, { readCredential: false })
    if (!active) return 2
    if (command === 'validate') return 0
    if (!active.canPrune) print('Retained entries are not deployed; a real run would refuse to prune')
    return (await active.sync.prune('dry-run', print)) ? 0 : 1
  }
  if (command === 'import-only') {
    return withLock(join(deployment.root, '.state', 'sync.lock'), async () => {
      const active = await readDeployment(deployment, { readCredential: false })
      if (!active?.canPrune) {
        log('Import-only requires matching catalog and retained entries')
        return 2
      }
      return (await active.sync.reconcile({ pruneAfter: false, mode: 'import-only' })) ? 0 : 1
    })
  }
  return withLock(join(deployment.root, '.state', 'sync.lock'), async () => {
    const active = await withLock(join(deployment.root, '.state', 'request.lock'), async () => {
      if (command === 'sync') await rm(join(deployment.root, '.state', 'pending'), { force: true })
      return readDeployment(deployment, { readCredential: command === 'sync' })
    })
    if (!active) return 2
    if (command === 'prune') return active.canPrune && (await active.sync.prune('apply', log)) ? 0 : 1
    return (await active.sync.reconcile({ pruneAfter: active.canPrune })) ? 0 : 1
  })
}

interface RegistryCommand {
  readonly action: 'probe' | 'publish-pack' | 'run'
  readonly root: string
  readonly catalogPath: string
  readonly operands: readonly string[]
  readonly command: readonly string[]
  readonly dryRun: boolean
  readonly generated?: string
}

async function registryCommand(options: RegistryCommand): Promise<number> {
  const { action, root, catalogPath, operands, generated, dryRun, command } = options
  const catalog = catalogSchema.parse(await readJson(catalogPath))
  const readOnly = env['LOCAL_MODELS_READ_ONLY'] === '1'
  const stores = readOnly ? {
    install: env['LOCAL_MODELS_SANDBOX_INSTALL'],
    scratch: env['LOCAL_MODELS_SANDBOX_SCRATCH'],
  } : undefined
  const selection = { aliases: operands, ...(generated === undefined ? {} : { generated }) }
  if (action === 'run') {
    return launch({ ...selection, root, catalog, command, ...(stores === undefined ? {} : { sandboxStores: stores }) })
  }
  if (action === 'probe') return printProbe({ root, catalog, selection, stores })
  const [input, output] = operands
  if (readOnly || input === undefined) throw new Error('publish-pack requires a writable host')
  if (dryRun && operands.length === 1) {
    await checkPackDestination({ root, catalog }, input)
  } else if (!dryRun && output !== undefined && operands.length === 2) {
    await publishPack({ root, catalog }, input, output)
  } else {
    throw new Error('publish-pack needs INPUT and OUTPUT, or --dry-run OUTPUT')
  }
  return 0
}

async function printProbe({ root, catalog, selection, stores }: {
  readonly root: string
  readonly catalog: Catalog
  readonly selection: Parameters<typeof probeModels>[2]
  readonly stores: SandboxStoreIdentities | undefined
}): Promise<number> {
  const result = stores === undefined
    ? { paths: await probeModels(root, catalog, selection), leases: [] }
    : await sandboxModels(root, catalog, selection, { stores })
  try {
    for (const path of result.paths.values()) print(path)
    return 0
  } finally {
    for (const lease of result.leases) await lease.close()
  }
}

async function cacheCommand(options: {
  readonly root: string
  readonly catalogPath: string
  readonly operands: readonly string[]
  readonly tier: string | undefined
  readonly extraArguments: boolean
}): Promise<number> {
  const [alias] = options.operands
  const tier = cacheTierName.safeParse(options.tier)
  if (alias === undefined || options.operands.length !== 1 || !tier.success || options.extraArguments) {
    throw new Error('Usage: local-models cache ALIAS --tier scratch|install')
  }
  if (env['LOCAL_MODELS_READ_ONLY'] === '1') throw new Error('cache requires a writable host')
  const catalog = catalogSchema.parse(await readJson(options.catalogPath))
  print(await cacheModel(options.root, catalog, alias, tier.data))
  return 0
}

async function printSandboxStores(catalogPath: string): Promise<number> {
  const catalog = catalogSchema.parse(await readJson(catalogPath))
  for (const { name, path, identity } of await sandboxStores(catalog)) print(`${name}\t${path}\t${identity}`)
  return 0
}

async function readOptional<T>(path: string, parse: (value: unknown) => T): Promise<T | undefined> {
  return (await statIfPresent(path)) ? parse(await readJson(path)) : undefined
}

async function preflight(options: {
  readonly catalogPath: string
  readonly retainedPath: string
  readonly root: string
  readonly sourceCatalog: string | undefined
  readonly references: readonly string[]
  readonly scan: readonly string[]
  readonly json: boolean
  readonly separator: number
  readonly generated: string | undefined
}): Promise<number> {
  if (options.separator !== -1 || options.generated !== undefined) throw new Error('Unexpected arguments for preflight')
  if (!options.references.length && !options.scan.length) throw new Error('preflight needs a reference or --scan PATH')
  const readinessPath = join(options.root, 'readiness.json')
  const sourcePath = options.sourceCatalog ?? env['LOCAL_MODELS_SOURCE_CATALOG'] ?? join(homedir(), 'nix/pkgs/local-models/catalog.json')
  const readiness = await readOptional(readinessPath, (value) => readinessReport.parse(value))
  const retained = await readOptional(options.retainedPath, (value) => retainedSchema.parse(value))
  const source = await readOptional(sourcePath, (value) => catalogSchema.parse(value))
  const catalogs: Catalogs = {
    deployed: catalogSchema.parse(await readJson(options.catalogPath)),
    ...(readiness === undefined ? {} : { readiness }),
    ...(retained === undefined ? {} : { retained }),
    ...(source === undefined ? {} : { source }),
  }
  const checker = new Preflight(catalogs)
  const aliases = knownAliases(catalogs)
  const wanted = new Map<string, { reference: Reference; sources: Source[] }>()
  const want = (reference: Reference, source?: Source): void => {
    const key = referenceKey(reference)
    const item = wanted.get(key) ?? { reference, sources: [] }
    if (source !== undefined && !item.sources.some((s) => s.file === source.file && s.line === source.line)) item.sources.push(source)
    wanted.set(key, item)
  }
  for (const text of options.references) want(parseReference(text, aliases))
  const scan = options.scan.length ? await scanPython(options.scan) : undefined
  for (const finding of scan?.findings ?? []) want(finding.reference, { file: finding.file, line: finding.line })
  const report: Report = {
    readiness: readiness === undefined ? undefined : { current: checker.readinessCurrent, complete: readiness.complete },
    results: [...wanted.values()].map(({ reference, sources }) => checker.check(reference, sources)),
    unresolved: scan?.unresolved ?? [],
  }
  if (options.json) {
    print(JSON.stringify({
      catalog: options.catalogPath,
      readinessPath,
      sourceCatalog: source === undefined ? null : sourcePath,
      ...report,
      readiness: report.readiness ?? null,
      scannedFiles: scan?.files ?? 0,
      summary: { ...summary(report.results), unresolved: report.unresolved.length },
      ready: preflightPassed(report),
    }, null, 2))
  } else {
    print(renderText(report))
  }
  return preflightPassed(report) ? 0 : 1
async function stageCommand(aliases: readonly string[]): Promise<number> {
  if (aliases.length === 0) throw new Error('stage needs at least one ALIAS')
  const directory = requestDirectory()
  if (!(await sendRequest(directory, 'queued', aliases))) {
    log(`local-models: ${directory} is missing; restart the sandbox or start local-models-stage.path on the host`)
    return 1
  }
  log(`local-models: asked the host to copy ${aliases.join(', ')} to the scratch SSD`)
  return 0
}

async function serveStageRequests(root: string, catalogPath: string, idleDays: number | undefined): Promise<number> {
  if (env['LOCAL_MODELS_READ_ONLY'] === '1') throw new Error('stage-requests requires a writable host')
  const directory = requestDirectory()
  await ensureRequestDirectory(directory)
  // Requests that arrive while copying are picked up by the next round.
  for (let round = 0; round < 64; round += 1) {
    const batch = await consumeRequests(directory, log)
    if (batch.order.length === 0) break
    const catalog = catalogSchema.parse(await readJson(catalogPath))
    const known = batch.order.filter(alias => Object.hasOwn(catalog.entries, alias))
    for (const alias of batch.order.filter(alias => !known.includes(alias))) log(`local-models: ${alias} is not in the catalog`)
    await recordLoads(root, catalog, batch.loads).catch((error: unknown) => {
      log(`local-models: usage not recorded: ${error instanceof Error ? error.message : String(error)}`)
    })
    for (const alias of known) {
      const entry = catalog.entries[alias]
      if (entry?.cacheTier === 'media') continue
      try {
        log(`local-models: ${alias} ready at ${await cacheModel(root, catalog, alias, 'scratch', { manual: false })}`)
      } catch (error) {
        log(error instanceof Error ? error.message : String(error))
      }
    }
  }
  if (idleDays !== undefined) {
    const catalog = catalogSchema.parse(await readJson(catalogPath))
    await evictIdle(root, catalog, idleDays, { log })
  }
  return 0
}

function checkCommandOptions(command: z.infer<typeof commandSchema>, options: {
  readonly 'dry-run'?: boolean
  readonly tier?: string
  readonly scan?: string[]
  readonly json?: boolean
  readonly 'source-catalog'?: string
  readonly 'idle-days'?: string
}): void {
  if (options['dry-run'] && command !== 'prune' && command !== 'publish-pack')
    throw new Error('--dry-run is supported by prune and publish-pack')
  if (options.tier !== undefined && command !== 'cache') throw new Error('--tier is supported by cache')
  if ((options.scan !== undefined || options.json !== undefined || options['source-catalog'] !== undefined) &&
      command !== 'preflight') throw new Error('--scan, --json and --source-catalog are supported by preflight')
  if (options['idle-days'] !== undefined && command !== 'stage-requests') throw new Error('--idle-days is supported by stage-requests')
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const separator = argv.indexOf('--')
  const { positionals, values } = parseArgs({
    args: separator === -1 ? argv : argv.slice(0, separator),
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      catalog: { type: 'string' },
      retained: { type: 'string' },
      'dry-run': { type: 'boolean' },
      generated: { type: 'string' },
      tier: { type: 'string' },
      scan: { type: 'string', multiple: true },
      json: { type: 'boolean' },
      'source-catalog': { type: 'string' },
      'idle-days': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    print(usage)
    return 0
  }
  const [commandArg, ...operands] = positionals
  const command = commandSchema.parse(commandArg)
  checkCommandOptions(command, values)
  if (command === 'split') return splitCatalog(operands)
  const root = resolve(values.root ?? env['MODEL_ROOT'] ?? join(homedir(), '.local/share/models'))
  const state = join(root, '.state')
  const requestLock = join(state, 'request.lock')
  const pending = join(state, 'pending')
  const catalogPath = values.catalog ?? join(root, 'catalog.json')
  const childCommand = separator === -1 ? [] : argv.slice(separator + 1)
  if (command === 'preflight') {
    return preflight({
      separator, generated: values.generated,
      catalogPath, root, references: operands, scan: values.scan ?? [], json: values.json ?? false,
      retainedPath: values.retained ?? join(state, 'retained.json'), sourceCatalog: values['source-catalog'],
    })
  }
  if (command === 'sandbox-stores') return printSandboxStores(catalogPath)
  if (command === 'stage') {
    if (separator !== -1) throw new Error('stage takes only aliases')
    return stageCommand(operands)
  }
  if (command === 'stage-requests') {
    if (operands.length > 0 || separator !== -1) throw new Error('stage-requests takes no arguments')
    const idle = values['idle-days']
    const idleDays = idle === undefined ? undefined : z.coerce.number().positive().parse(idle)
    return serveStageRequests(root, catalogPath, idleDays)
  }
  if (command === 'cache') {
    return cacheCommand({
      root, catalogPath, operands, tier: values.tier,
      extraArguments: separator !== -1 || values.generated !== undefined || values.retained !== undefined,
    })
  }
  if (command === 'probe' || command === 'publish-pack' || command === 'run') {
    return registryCommand({
      action: command, operands, root, catalogPath, dryRun: values['dry-run'] ?? false,
      ...(values.generated === undefined ? {} : { generated: values.generated }),
      command: childCommand,
    })
  }
  if (operands.length > 0 || separator !== -1 || values.generated !== undefined) throw new Error('Unexpected positional arguments')
  if (command === 'request') {
    await withLock(requestLock, async () => {
      const handle = await open(pending, 'a')
      try {
        const now = new Date()
        await handle.utimes(now, now)
      } finally {
        await handle.close()
      }
    })
    return 0
  }
  const retainedPath = values.retained ?? join(state, 'retained.json')
  if (command === 'status') return status(root, catalogPath)

  const deployment = { root, catalogPath, retainedPath }

  return reconcileCommand(deployment, command, values['dry-run'] ? 'dry-run' : 'apply')
}

try {
  process.exitCode = await main()
} catch (error) {
  const detail = ['run', 'probe', 'publish-pack', 'cache', 'sandbox-stores', 'preflight', 'stage', 'stage-requests'].some(command => process.argv.includes(command))
    && error instanceof Error ? error.message : errorName(error)
  log(`local-models: ${detail}`)
  process.exitCode = 2
}
