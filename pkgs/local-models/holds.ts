import { join } from 'node:path'
import { z } from 'zod'

import { aliasName } from './catalog.ts'
import { atomicJson, lockFile, readJson, withLock } from './storage.ts'

const holdsSchema = z.record(aliasName, z.number())

function holdsPath(root: string): string {
  return join(root, '.state', 'stage-holds.json')
}

function holdsLock(root: string): string {
  return join(root, '.state', 'stage-holds.lock')
}

async function readHolds(root: string, now: number): Promise<Map<string, number>> {
  const parsed = holdsSchema.safeParse(await readJson(holdsPath(root)).catch(() => ({})))
  if (!parsed.success) process.stderr.write(`local-models: ignoring unreadable holds in ${holdsPath(root)}\n`)
  return new Map(Object.entries(parsed.success ? parsed.data : {}).filter(([, until]) => until > now))
}

// Queued jobs wait on these aliases until the given time, whichever process places or evicts copies meanwhile.
export async function addHolds(root: string, aliases: readonly string[], until: number, now = Date.now()): Promise<void> {
  if (aliases.length === 0) return
  await withLock(holdsLock(root), async () => {
    const holds = await readHolds(root, now)
    for (const alias of aliases) holds.set(alias, Math.max(until, holds.get(alias) ?? 0))
    await atomicJson(holdsPath(root), Object.fromEntries(holds))
  })
}

export async function heldUntil(root: string, now = Date.now()): Promise<ReadonlyMap<string, number>> {
  return readHolds(root, now)
}

// Removes copies only while no hold can be added, so a hold taken during a long copy is seen here or comes after the removal.
export async function unlessHeld<T>(root: string, aliases: readonly string[], remove: () => Promise<T>): Promise<T | undefined> {
  const lock = await lockFile(holdsLock(root), 'shared')
  if (lock === undefined) throw new Error(`Cannot acquire ${holdsLock(root)}`)
  try {
    const held = await readHolds(root, Date.now())
    if (aliases.some(alias => held.has(alias))) return undefined
    return await remove()
  } finally {
    await lock.close()
  }
}
