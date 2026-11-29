import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { isObject } from "./json-object.js";

export type Request = Record<string, unknown>;
export type Emit = (stream: "out" | "err", text: string) => Promise<void>;
export type Runtime = "runsc" | "runc";

export const ownerLabel = "agent-sandbox.runner.owner";
export const kindLabel = "agent-sandbox.runner.kind";
export const projectLabel = "agent-sandbox.runner.project";
export const maxOutputLines = 10_000;

export class Refused extends Error {}

export class PortUnavailable extends Refused {}

export function requested(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

export function refuse(message: string): never {
  throw new Refused(message);
}

export function log(message: string): void {
  process.stderr.write(`agent-sandbox-runner: ${message}\n`);
}

export const quiet: Emit = async () => {
  // Internal Docker calls discard streamed output.
};

export function hash(text: string, length = 10): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

export function display(value: unknown): string {
  return value === undefined || value === null ? "None" : inspect(value);
}

export function integer(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) return Number(value);
  throw new TypeError(`expected an integer: ${display(value)}`);
}

export function objectOrEmpty(value: unknown): Request {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw new TypeError("expected a mapping");
  return value;
}

export function arrayOrEmpty(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError("expected a list");
  return value;
}

export function string(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("expected a string");
  return value;
}

export function argumentsFor(request: Request): string[] {
  const argv: unknown = request["argv"];
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((arg: unknown) => typeof arg === "string")) {
    refuse("argv must be a non-empty list of strings");
  }
  return argv;
}

export function environmentArgs(request: Request): string[] {
  return arrayOrEmpty(request["env"]).flatMap((item) => {
    if (typeof item !== "string" || !/^[A-Z_]\w*=/i.test(item)) {
      refuse(`env entries must be NAME=value: ${display(item)}`);
    }
    return ["--env", item];
  });
}

export function timeoutFor(request: Request): number {
  const input = request["timeout"];
  const timeout = integer(requested(input) ? input : 1800);
  const max = 4 * 3600;
  if (timeout <= 0 || timeout > max) refuse(`timeout must be between 1 and ${max} seconds`);
  return timeout;
}

export function tailFor(request: Request): string {
  const input = request["tail"];
  return String(Math.min(integer(requested(input) ? input : 200), maxOutputLines));
}
