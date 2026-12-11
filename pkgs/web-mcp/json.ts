// Readers for JSON from other processes: a field of the wrong type reads as missing.
export type Json = Record<string, unknown>

export const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {}

export const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

export const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined

export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : []

export function parse(text: string): unknown {
  return JSON.parse(text) as unknown
}
