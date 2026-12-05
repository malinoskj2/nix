export const BOT = /^[a-z][a-z0-9-]{0,31}$/;
export const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
export const SHA = /^[0-9a-f]{40}$/;
export const ITEM = /^[A-Za-z0-9._:-]{1,80}$/;
export const MAX_LINE = 24 * 1024 * 1024;

export class Refused extends Error {}

export type JsonObject = Record<string, unknown>;
export type Log = (record: JsonObject) => void;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function objects(value: unknown): JsonObject[] {
  return array(value).filter(isObject);
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function strings(value: unknown): string[] {
  return array(value).filter((item): item is string => typeof item === "string");
}

export function int(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

export function clip(text: unknown, limit = 200): string {
  const value = text instanceof Error ? text.message : typeof text === "string" ? text : JSON.stringify(text) ?? "";
  return Array.from(value.replaceAll(/[\r\n\t]+/g, " ")).slice(0, limit).join("");
}

export function requireString(request: JsonObject, key: string, pattern?: RegExp, label = key): string {
  const value = request[key];
  if (typeof value !== "string" || value === "" || (pattern !== undefined && !pattern.test(value))) {
    throw new Refused(`${label} is missing or malformed`);
  }
  return value;
}

export function requireNumber(request: JsonObject, key: string): number {
  const value = request[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Refused(`${key} must be a positive integer`);
  }
  return value;
}

export function optionalString(request: JsonObject, key: string, pattern?: RegExp): string | undefined {
  const value = request[key];
  if (value === undefined || value === null || value === "") return undefined;
  return requireString(request, key, pattern);
}
