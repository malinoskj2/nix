import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { constants, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { aliasName } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { children, link } from './storage.ts'
import { sandboxModels, sandboxViewCopies, selectModels } from './tier-cache.ts'

interface Launch {
  readonly aliases: readonly string[]
  readonly generated?: string
  readonly command: readonly string[]
  readonly root: string
  readonly catalog: Catalog
  readonly access: 'cache' | 'sandbox'
  readonly canonicalViews?: string | undefined
}

export async function launch({ aliases, generated, command, root, catalog, access, canonicalViews }: Launch): Promise<number> {
  const wanted = [...new Set(aliases.map(alias => aliasName.parse(alias)))]
  if ((wanted.length === 0 && generated === undefined) || command.length === 0) {
    throw new Error('run needs at least one ALIAS and -- COMMAND')
  }
  if (catalog.cacheTiers === undefined) {
    throw new Error('Model tiers are not configured in this catalog')
  }
  const requested = { aliases: wanted, ...(generated === undefined ? {} : { generated }) }
  const selection = access === 'sandbox'
    ? await sandboxModels(root, catalog, requested, { canonicalViews })
    : await selectModels(root, catalog, requested)
  let directory: string | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'model-load-'))
    for (const [alias, path] of selection.paths) await link(path, join(directory, alias))
    const artifact = generated === undefined ? undefined : [...selection.paths.values()].at(-1)
    return await runWithLeases(command, {
      ...process.env,
      MODEL_LOAD_ROOT: wanted.length > 0 ? directory : process.env['MODEL_LOAD_ROOT'],
      ...(artifact === undefined ? {} : { MODEL_GENERATED_PATH: artifact }),
      MODEL_ROOT: root,
      ...(selection.paths.has('img2video') ? { IMG2VIDEO_MODELS: join(directory, 'img2video') } : {}),
      ...(selection.paths.has('sam2.1') ? { SAM: join(directory, 'sam2.1') } : {}),
    }, selection.leases)
  } finally {
    try {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  }
}

export async function launchSandboxViews(options: {
  readonly root: string
  readonly catalog: Catalog
  readonly canonical: string
  readonly command: readonly string[]
}): Promise<number> {
  const { root, catalog, canonical, command } = options
  const output = join(root, 'views')
  if ((await children(output)).length !== 0) throw new Error(`Sandbox model projection needs an empty directory at ${output}`)
  const { paths, leases } = await sandboxViewCopies(root, catalog)
  try {
    const projectedAliases = new Set([...paths.keys()].map(path => dirname(path)))
    for (const alias of await children(canonical)) {
      const source = join(canonical, alias.name)
      const destination = join(output, alias.name)
      if (!projectedAliases.has(destination)) {
        await link(source, destination)
        continue
      }
      for (const version of await children(source)) {
        const view = join(destination, version.name)
        if (!paths.has(view)) await link(join(source, version.name), view)
      }
    }
    for (const [view, path] of paths) await link(path, view)
    return await runWithLeases(command, { ...process.env, LOCAL_MODELS_CANONICAL_VIEWS: canonical }, leases)
  } finally {
    for (const lease of leases) await lease.close()
  }
}

async function runWithLeases(command: readonly string[], env: NodeJS.ProcessEnv, leases: readonly FileHandle[]): Promise<number> {
  const [executable, ...args] = command
  if (executable === undefined) throw new Error('Missing command')
  // The child also holds the leases if the wrapper exits before it does.
  const child = spawn(executable, args, {
    env,
    stdio: ['inherit', 'inherit', 'inherit', ...leases.map(lease => lease.fd)],
  })
  const terminate = (): void => { child.kill('SIGTERM') }
  const interrupt = (): void => { child.kill('SIGINT') }
  process.on('SIGTERM', terminate)
  process.on('SIGINT', interrupt)
  try {
    return await new Promise<number>((accept, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => accept(code ?? 128 + constants.signals[signal ?? 'SIGTERM']))
    })
  } finally {
    process.off('SIGTERM', terminate)
    process.off('SIGINT', interrupt)
  }
}
