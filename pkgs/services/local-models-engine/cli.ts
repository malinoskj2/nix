import { writeSync } from 'node:fs'
import { mkdir, readFile, readlink, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'

import { aliasName, catalogSchema, retainedSchema, split } from './catalog.ts'
import type { Catalog, Retained } from './catalog.ts'
import { checkPackDestination, publishPack } from './media-write.ts'
import { selectCopies, selectInSandbox, selectOnHost } from './select.ts'
import type { Load } from './select.ts'
import { writeExtras } from './sources.ts'
import { atomicJson, errorName, hasCode, readJson, statIfPresent, withLock } from './storage.ts'
import { idleDaysSchema, rebalanceCommand, serveStage, tierStatus } from './stage-commands.ts'
import { Sync } from './sync.ts'
import { cacheModel, cacheTierName, probeModels, retireSSD, sandboxModels, sandboxStores, tierDirectories } from './tier-cache.ts'
import { stalledExit, Watch } from './transfer.ts'

const usage = `Usage: local-models-engine COMMAND --root DIRECTORY [--catalog FILE] [--retained FILE]

The program behind local-models and its services. It owns every write to the model stores.

  sync | import-only | validate | prune [--apply]
  split SOURCE OUTPUT [--usage-dir DIR]
  probe ALIAS... | probe --generated PATH
  sandbox-stores
  stage-service [--idle-days N] [--socket PATH]
  rebalance [--idle-days N]
  report [--idle-days N]
  cache ALIAS --tier scratch|install
  retire-ssd [--apply]
  publish-pack INPUT OUTPUT | publish-pack --dry-run OUTPUT
  select ALIAS... [--generated PATH] [--accepted ALIAS]... [--copies]
      Print each model's path and every lease file as JSON, and keep them leased until stdin ends.
      Prints {"busy":true} when another process holds the tiers; --copies then takes what is on the SSDs.`

const commandSchema = z.enum([
  'sync', 'import-only', 'validate', 'prune', 'split', 'probe', 'sandbox-stores', 'stage-service', 'rebalance', 'report',
  'cache', 'retire-ssd', 'publish-pack', 'select',
])
type Command = z.infer<typeof commandSchema>

class UsageError extends Error {}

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

async function reconcileCommand(
  deployment: Deployment, command: 'sync' | 'validate' | 'prune' | 'import-only', mode: 'dry-run' | 'apply',
): Promise<boolean> {
  if (command === 'validate' || (command === 'prune' && mode === 'dry-run')) {
    const active = await readDeployment(deployment, { readCredential: false })
    if (!active || command === 'validate') return active !== undefined
    if (!active.canPrune) print('Retained entries are not deployed; a real run would refuse to prune')
    return active.sync.prune('dry-run', print)
  }
  if (command === 'import-only') {
    return withLock(join(deployment.root, '.state', 'sync.lock'), async () => {
      const active = await readDeployment(deployment, { readCredential: false })
      if (!active?.canPrune) {
        log('Import-only requires matching catalog and retained entries')
        return false
      }
      return active.sync.reconcile({ pruneAfter: false, mode: 'import-only' })
    })
  }
  return withLock(join(deployment.root, '.state', 'sync.lock'), async () => {
    const active = await withLock(join(deployment.root, '.state', 'request.lock'), async () => {
      if (command === 'sync') await rm(join(deployment.root, '.state', 'pending'), { force: true })
      return readDeployment(deployment, { readCredential: command === 'sync' })
    })
    if (!active) return false
    if (command === 'prune') return active.canPrune && active.sync.prune('apply', log)
    return active.sync.reconcile({ pruneAfter: active.canPrune })
  })
}

function sandboxIdentities() {
  return env['LOCAL_MODELS_READ_ONLY'] === '1' ? {
    install: env['LOCAL_MODELS_SANDBOX_INSTALL'],
    scratch: env['LOCAL_MODELS_SANDBOX_SCRATCH'],
  } : undefined
}

async function selectCommand(load: Load, options: { readonly accepted: readonly string[]; readonly copies: boolean }): Promise<void> {
  if (load.catalog.cacheTiers === undefined) throw new Error('Model tiers are not configured in this catalog')
  const stores = sandboxIdentities()
  const selection = options.copies ? await selectCopies(load)
    : stores === undefined ? await selectOnHost(load)
      : await selectInSandbox(load, new Set(options.accepted), stores)
  if (selection === undefined) {
    print(JSON.stringify({ busy: true }))
    return
  }
  const tiers = [...tierDirectories(load.catalog)]
  const models = [...selection.paths].map(([alias, path]) => ({
    alias, path, tier: tiers.find(([, directory]) => path.startsWith(`${directory}/`))?.[0] ?? null,
  }))
  const leases = await Promise.all(selection.leases.map(async lease => readlink(`/proc/self/fd/${lease.fd}`)))
  print(JSON.stringify({ models, leases }))
  // The caller takes its own shared locks on the lease files before it lets go of these.
  process.stdin.resume()
  await new Promise<void>(accept => { process.stdin.once('close', accept) })
  for (const lease of selection.leases) await lease.close()
}

async function probeCommand({ root, catalog, aliases, generated }: Load): Promise<void> {
  const selection = { aliases, ...(generated === undefined ? {} : { generated }) }
  const stores = sandboxIdentities()
  const { paths, leases } = stores === undefined
    ? { paths: await probeModels(root, catalog, selection), leases: [] }
    : await sandboxModels(root, catalog, selection, { stores })
  for (const path of paths.values()) print(path)
  for (const lease of leases) await lease.close()
}

async function splitCommand(operands: readonly string[], usageDirectory: string | undefined, root: string | undefined): Promise<void> {
  const [source, output] = operands
  if (source === undefined || output === undefined || operands.length > 2) throw new UsageError('split needs SOURCE and OUTPUT')
  const { consumer, retained } = split(catalogSchema.parse(await readJson(source)))
  await mkdir(output, { recursive: true })
  await atomicJson(join(output, 'catalog.json'), consumer)
  await atomicJson(join(output, 'retained.json'), retained)
  await writeExtras({ catalog: consumer, usageDirectory, root: root === undefined ? undefined : resolve(root), output })
}

const allowed: Readonly<Record<Command, readonly string[]>> = {
  sync: ['retained'], 'import-only': ['retained'], validate: ['retained'], prune: ['retained', 'dry-run', 'apply'],
  split: ['usage-dir'], probe: ['generated'], 'sandbox-stores': [],
  'stage-service': ['idle-days', 'socket'], rebalance: ['idle-days'], report: ['idle-days'],
  cache: ['tier'], 'retire-ssd': ['apply'], 'publish-pack': ['dry-run'], select: ['generated', 'accepted', 'copies'],
}
const takesOperands = new Set<Command>(['split', 'probe', 'cache', 'publish-pack', 'select'])
const writesOnHost = new Set<Command>(['stage-service', 'cache', 'publish-pack'])

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        catalog: { type: 'string' },
        retained: { type: 'string' },
        'dry-run': { type: 'boolean' },
        apply: { type: 'boolean' },
        generated: { type: 'string' },
        accepted: { type: 'string', multiple: true },
        copies: { type: 'boolean' },
        'usage-dir': { type: 'string' },
        tier: { type: 'string' },
        'idle-days': { type: 'string' },
        socket: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

async function main(): Promise<boolean> {
  const { positionals, values } = parse()
  if (values.help) {
    print(usage)
    return true
  }
  const [name, ...operands] = positionals
  const named = commandSchema.safeParse(name)
  if (!named.success) throw new UsageError(name === undefined ? 'no command given' : `unknown command ${name}`)
  const command = named.data
  for (const option of Object.keys(values)) {
    if (!['root', 'catalog', ...allowed[command]].includes(option)) throw new UsageError(`--${option} doesn't go with ${command}`)
  }
  if (operands.length > 0 && !takesOperands.has(command)) throw new UsageError(`${command} takes no operands`)
  if (writesOnHost.has(command) && env['LOCAL_MODELS_READ_ONLY'] === '1') throw new Error(`${command} requires a writable host`)
  if (command === 'split') {
    await splitCommand(operands, values['usage-dir'], values.root)
    return true
  }
  const root = resolve(values.root ?? env['MODEL_ROOT'] ?? join(homedir(), '.local/share/models'))
  const catalogPath = values.catalog ?? join(root, 'catalog.json')
  const idle = idleDaysSchema.optional().safeParse(values['idle-days'])
  if (!idle.success) throw new UsageError('--idle-days needs a number above 0')
  const idleDays = idle.data
  if (command === 'sync' || command === 'validate' || command === 'prune' || command === 'import-only') {
    if (values.apply && values['dry-run']) throw new UsageError('prune takes either --apply or --dry-run')
    const deployment = { root, catalogPath, retainedPath: values.retained ?? join(root, '.state', 'retained.json') }
    return reconcileCommand(deployment, command, values.apply ? 'apply' : 'dry-run')
  }
  if (command === 'stage-service') {
    await serveStage({ root, catalogPath, idleDays, socketPath: values.socket })
    return true
  }
  if (command === 'rebalance') {
    await rebalanceCommand(root, catalogPath, idleDays)
    return true
  }
  const catalog = catalogSchema.parse(await readJson(catalogPath))
  if (command === 'report') {
    await tierStatus(root, catalog, idleDays).catch((error: unknown) => {
      print(`SSD tiers unavailable: ${error instanceof Error ? error.message : String(error)}`)
    })
    return true
  }
  if (command === 'sandbox-stores') {
    for (const { name, path, identity } of await sandboxStores(catalog)) print(`${name}\t${path}\t${identity}`)
    return true
  }
  if (command === 'select' || command === 'probe') {
    if (operands.length === 0 && values.generated === undefined) throw new UsageError(`${command} needs an ALIAS or --generated PATH`)
    const load: Load = {
      root, catalog, env, log, aliases: [...new Set(operands.map(alias => aliasName.parse(alias)))],
      ...(values.generated === undefined ? {} : { generated: values.generated }),
    }
    if (command === 'probe') await probeCommand(load)
    else await selectCommand(load, { accepted: values.accepted ?? [], copies: values.copies ?? false })
    return true
  }
  if (command === 'retire-ssd') {
    if (values.apply && (env['LOCAL_MODELS_READ_ONLY'] === '1' || values.catalog !== undefined))
      throw new Error('retire-ssd --apply requires the deployed host catalog')
    return retireSSD(root, catalog, values.apply ? 'apply' : 'preview', print)
  }
  const [first, second] = operands
  if (command === 'cache') {
    const tier = cacheTierName.safeParse(values.tier)
    if (first === undefined || operands.length !== 1 || !tier.success) throw new UsageError('cache needs ALIAS --tier scratch|install')
    print(await cacheModel(root, catalog, first, tier.data))
    return true
  }
  if (values['dry-run'] && first !== undefined && operands.length === 1) await checkPackDestination({ root, catalog }, first)
  else if (!values['dry-run'] && first !== undefined && second !== undefined && operands.length === 2) await publishPack({ root, catalog }, first, second)
  else throw new UsageError('publish-pack needs INPUT and OUTPUT, or --dry-run OUTPUT')
  return true
}

try {
  process.exitCode = await main() ? 0 : 1
} catch (error) {
  const syncing = process.argv.slice(2).includes('sync')
  const detail = !(error instanceof Error) || (syncing && !(error instanceof UsageError)) ? errorName(error)
    : error instanceof z.ZodError ? z.prettifyError(error) : error.message
  log(`local-models: ${detail}`)
  process.exitCode = error instanceof UsageError ? 2 : 1
}
