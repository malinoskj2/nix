export const MAX_REQUEST = 64 * 1024 * 1024;
export const MAX_UPLOAD = 20 * 1024 * 1024;
export const MAX_UPLOAD_TOTAL = 40 * 1024 * 1024;
export const MAX_UPLOADS = 8;
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
export const ENDPOINT = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){1,5}$/;
export const UPLOAD_REF = /^@upload:(\d{1,2})$/;

export class Refused extends Error {}

export type JsonObject = Record<string, unknown>;
export type Log = (record: JsonObject) => void;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function clip(value: unknown, limit = 300): string {
  const text = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value) ?? "";
  return Array.from(text.replaceAll(/[\p{Cc}]+/gu, " ")).slice(0, limit).join("");
}

export function money(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function usd(value: number): string {
  return `$${money(value).toFixed(value < 0.1 ? 4 : 2)}`;
}

export interface Caller {
  cwd: string;
  root: string;
  sandbox: string;
  session: string;
  pid: number | null;
}

export function caller(value: unknown, pid: number | null): Caller {
  const raw = object(value);
  return {
    cwd: clip(raw["cwd"], 300),
    root: clip(raw["root"], 300),
    sandbox: clip(raw["sandbox"], 100),
    session: clip(raw["session"], 100),
    pid,
  };
}

export interface FileFrame {
  name: string;
  size: number;
  url: string;
}
