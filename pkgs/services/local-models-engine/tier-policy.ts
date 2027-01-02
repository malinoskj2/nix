import { z } from 'zod'

import { aliasName } from './catalog.ts'

const halfLifeMs = 7 * 24 * 60 * 60 * 1000
const loadScore = z.object({ score: z.number().nonnegative(), lastLoad: z.number().int().nonnegative() })
export const usageSchema = z.record(aliasName, loadScore)
export type Usage = z.infer<typeof usageSchema>

export function scoreAt(load: Usage[string] | undefined, now: number): number {
  if (!load) return 0
  return load.score * 2 ** (-Math.max(0, now - load.lastLoad) / halfLifeMs)
}

export function byUse(usage: ReadonlyMap<string, Usage[string]>, now: number): (left: string, right: string) => number {
  return (left, right) =>
    scoreAt(usage.get(left), now) - scoreAt(usage.get(right), now) ||
    (usage.get(left)?.lastLoad ?? 0) - (usage.get(right)?.lastLoad ?? 0) ||
    left.localeCompare(right)
}
