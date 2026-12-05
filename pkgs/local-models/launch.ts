import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

import { aliasName } from './catalog.ts'
import type { Catalog } from './catalog.ts'
import { link } from './storage.ts'
import { sandboxModels, selectModels } from './tier-cache.ts'
import type { SandboxStoreIdentities } from './tier-cache.ts'

interface Launch {
  readonly aliases: readonly string[]
  readonly generated?: string
  readonly command: readonly string[]
  readonly root: string
  readonly catalog: Catalog
  readonly sandboxStores?: SandboxStoreIdentities
}

export async function launch({ aliases, generated, command, root, catalog, sandboxStores }: Launch): Promise<number> {
  const wanted = [...new Set(aliases.map(alias => aliasName.parse(alias)))]
  const [executable, ...args] = command
  if ((wanted.length === 0 && generated === undefined) || executable === undefined) {
    throw new Error('run needs at least one ALIAS and -- COMMAND')
  }
  if (catalog.cacheTiers === undefined) {
    throw new Error('Model tiers are not configured in this catalog')
  }
  const requested = { aliases: wanted, ...(generated === undefined ? {} : { generated }) }
  const selection = sandboxStores === undefined
    ? await selectModels(root, catalog, requested)
    : await sandboxModels(root, catalog, requested, { stores: sandboxStores })
  let directory: string | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'model-load-'))
    for (const [alias, path] of selection.paths) await link(path, join(directory, alias))
    const artifact = generated === undefined ? undefined : [...selection.paths.values()].at(-1)
    // Pass the leases to the child as well so a wrapper crash does not release them on error.
    const child = spawn(executable, args, {
      env: {
        ...process.env,
        MODEL_LOAD_ROOT: wanted.length > 0 ? directory : process.env['MODEL_LOAD_ROOT'],
        ...(artifact === undefined ? {} : { MODEL_GENERATED_PATH: artifact }),
        MODEL_ROOT: root,
        ...(selection.paths.has('img2video') ? { IMG2VIDEO_MODELS: join(directory, 'img2video') } : {}),
        ...(selection.paths.has('sam3.1') ? { SAM: join(directory, 'sam3.1') } : {}),
      },
      stdio: ['inherit', 'inherit', 'inherit', ...selection.leases.map(lease => lease.fd)],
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
  } finally {
    try {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    } finally {
      for (const lease of selection.leases) await lease.close()
    }
  }
}
