export const AGENT = /^[a-z][a-z0-9-]{0,31}$/;
export const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const MAX_LINE = 512 * 1024;

export class Refused extends Error {}

export type JsonObject = Record<string, unknown>;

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

export function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function parseJson(text: string): unknown {
  return JSON.parse(text);
}

export function parseRequest(text: string): unknown {
  // JSON.parse otherwise erases the distinction between 1 and 1.0 for integer fields.
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    if (key !== "limit" && key !== "ttl" && key !== "maxSends") return value;
    if (typeof value !== "number" || !/[.e]/i.test(context?.source ?? "")) return value;
    return null;
  });
}

export function asciiJson(value: JsonObject, indent?: number): string {
  return JSON.stringify(value, null, indent).replaceAll(/[\u007f-\uffff]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length !== 0;
  if (isObject(value)) return Object.keys(value).length !== 0;
  return Boolean(value);
}

export function display(value: unknown): string {
  if (value == null) return "None";
  if (typeof value === "string") return value;
  return repr(value);
}

export function characters(text: string, limit: number): string {
  return text.length <= limit ? text : Array.from(text).slice(0, limit).join("");
}

export function clip(text: unknown, limit = 200): string {
  const value = text instanceof Error ? text.message : truthy(text) ? display(text) : "";
  return characters(value.replaceAll(/[\r\n\t]+/g, " "), limit);
}

export function repr(value: unknown): string {
  if (value == null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value !== "string") return JSON.stringify(value);
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replaceAll(/[\\\p{Cc}]/gu, (char) => {
    if (char === "\\") return "\\\\";
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "\t") return "\\t";
    return `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
  });
  return quote + escaped.replaceAll(quote, `\\${quote}`) + quote;
}

export type Log = (record: JsonObject) => void;
