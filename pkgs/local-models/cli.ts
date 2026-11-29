import { writeSync } from 'node:fs'
import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'

import { catalogSchema, fingerprint, retainedSchema, split } from './catalog.ts'
import type { Catalog, Retained } from './catalog.ts'
import { launch } from './launch.ts'
import { atomicJson, errorName, hasCode, readJson, statIfPresent, withLock } from './storage.ts'
import { Sync } from './sync.ts'
import { stalledExit, Watch } from './transfer.ts'

const usage = `Usage: local-models {sync,request,status,validate,prune,split,run}
  --root DIRECTORY       Model root (defaults to MODEL_ROOT)
  --catalog FILE         Override the deployed catalog
  --retained FILE        Override the retained entries
  --dry-run              List prune candidates without deleting them
  run ALIAS... -- CMD    Select and lease model paths under MODEL_LOAD_ROOT
  split SOURCE OUTPUT    Generate consumer and retained catalogs`

const commandSchema = z.enum(['sync', 'request', 'status', 'validate', 'prune', 'split', 'run'])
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
  deployment: Deployment, command: 'validate' | 'sync' | 'prune', mode: 'dry-run' | 'apply',
): Promise<number> {
  const initial = await readDeployment(deployment, { readCredential: false })
  if (!initial) return 2
  if (command === 'validate') return 0
  if (command === 'prune' && mode === 'dry-run') {
    if (!initial.canPrune) print('Retained entries are not deployed; a real run would refuse to prune')
    return (await initial.sync.prune('dry-run', print)) ? 0 : 1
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
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    print(usage)
    return 0
  }
  const [commandArg, ...operands] = positionals
  const command = commandSchema.parse(commandArg)
  if (command === 'split') return splitCatalog(operands)
  const root = resolve(values.root ?? env['MODEL_ROOT'] ?? join(homedir(), '.local/share/models'))
  const state = join(root, '.state')
  const requestLock = join(state, 'request.lock')
  const pending = join(state, 'pending')
  const catalogPath = values.catalog ?? join(root, 'catalog.json')
  if (command === 'run') {
    return launch({
      aliases: operands, root,
      ...(values.generated === undefined ? {} : { generated: values.generated }),
      command: separator === -1 ? [] : argv.slice(separator + 1),
      catalog: catalogSchema.parse(await readJson(catalogPath)),
      access: env['LOCAL_MODELS_READ_ONLY'] === '1' ? 'stream' : 'cache',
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
  const detail = process.argv.includes('run') && error instanceof Error ? error.message : errorName(error)
  log(`local-models: ${detail}`)
  process.exitCode = 2
}
