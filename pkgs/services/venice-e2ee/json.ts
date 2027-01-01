export type JsonObject = Record<string, unknown>

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function objectAt(value: JsonObject, key: string): JsonObject {
  const found = value[key]
  if (!isObject(found)) throw new TypeError(`${key} is not an object`)
  return found
}

export function stringAt(value: JsonObject, key: string): string {
  const found = value[key]
  if (typeof found !== 'string') throw new TypeError(`${key} is not a string`)
  return found
}

export function parseObject(text: string): JsonObject {
  const parsed: unknown = JSON.parse(text)
  if (!isObject(parsed)) throw new TypeError('expected a JSON object')
  return parsed
}
