import { readFileSync } from "node:fs";
import { ENDPOINT, isObject, object } from "./protocol.ts";

export interface Surcharge {
  fields: string[];
  values: string[] | null;
  add: number;
  perItem: boolean;
}

export interface Endpoint {
  description: string;
  price: number;
  unitField: string | null;
  maxUnits: number;
  surcharges: Surcharge[];
}

function surcharge(value: unknown, id: string): Surcharge {
  const { fields, values = null, add, perItem = false } = object(value);
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === "string");
  if (!strings(fields) || (values !== null && !strings(values)) || typeof perItem !== "boolean") {
    throw new TypeError(`bad surcharge for ${id}`);
  }
  return {
    fields, values: values === null ? null : values.map((item) => item.toLowerCase()), add: positive(add, `surcharge for ${id}`), perItem,
  };
}

// A selected file reserves this many regular downloads' worth of staging space.
export const OUTPUT_SLOTS = 4;
const RESULT_BYTES = 512 * 1024 * 1024;

// A temporary extra budget, reached only through its own socket, which the sandbox launcher mounts
// only into sandboxes started in `worktree`.
export interface Allowance {
  name: string;
  worktree: string;
  budgetUsd: number;
  since: number;
  expires: number;
}

export const ALLOWANCE_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_ALLOWANCE_DAYS = 30;

function allowance(value: unknown): Allowance {
  const { name, worktree, budgetUsd, since, expires } = object(value);
  if (typeof name !== "string" || !ALLOWANCE_NAME.test(name)) throw new TypeError("bad fal allowance name");
  if (typeof worktree !== "string" || !worktree.startsWith("/") || worktree.includes("\0") || /(^|\/)\.\.?(\/|$)/.test(worktree)) {
    throw new TypeError(`fal allowance ${name} needs an absolute worktree path`);
  }
  const start = typeof since === "string" ? Date.parse(since) : Number.NaN;
  const end = typeof expires === "string" ? Date.parse(expires) : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > MAX_ALLOWANCE_DAYS * 86400_000) {
    throw new TypeError(`fal allowance ${name} needs since before expires, at most ${MAX_ALLOWANCE_DAYS} days apart`);
  }
  return { name, worktree: worktree.replace(/\/+$/, ""), budgetUsd: positive(budgetUsd, `budgetUsd for ${name}`), since: start, expires: end };
}

export interface Config {
  keyFile: string;
  queueUrl: string;
  restUrl: string;
  apiUrl: string;
  outputHosts: string[];
  uploadHosts: string[];
  endpoints: Record<string, Endpoint>;
  limits: { perRequestUsd: number; perDayUsd: number; perDayRequests: number };
  maxDownloadBytes: number;
  maxOutputBytes: number;
  maxFiles: number;
  allowances: Allowance[];
}

function positive(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new TypeError(`fal config needs a positive ${name}`);
  return value;
}

function origin(value: unknown, fallback: string): string {
  const url = new URL(typeof value === "string" ? value : fallback);
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") throw new TypeError(`fal config URL ${url.href} must be a bare origin`);
  return url.origin;
}

function hosts(value: unknown, fallback: string[]): string[] {
  const list = value === undefined ? fallback : value;
  if (!Array.isArray(list) || !list.every((host) => typeof host === "string" && /^[a-z0-9.-]+(:[0-9]{1,5})?$/.test(host))) {
    throw new TypeError("fal config hosts must be lowercase host names, with a port only to allow that exact host and port");
  }
  return list as string[];
}

export function parseConfig(raw: unknown): Config {
  if (!isObject(raw) || !isObject(raw["endpoints"])) throw new TypeError("fal config needs endpoints");
  const keyFile = raw["keyFile"];
  if (typeof keyFile !== "string") throw new TypeError("fal config needs keyFile");
  const endpoints: Config["endpoints"] = {};
  for (const [id, entry] of Object.entries(raw["endpoints"])) {
    if (!ENDPOINT.test(id)) throw new TypeError(`bad fal endpoint id ${id}`);
    const { description = "", price, unitField = null, maxUnits = 1, surcharges = [] } = object(entry);
    if (typeof description !== "string" || (unitField !== null && typeof unitField !== "string")) {
      throw new TypeError(`bad fal endpoint ${id}`);
    }
    if (typeof maxUnits !== "number" || !Number.isInteger(maxUnits) || maxUnits < 1) throw new TypeError(`bad maxUnits for ${id}`);
    if (!Array.isArray(surcharges)) throw new TypeError(`bad surcharges for ${id}`);
    endpoints[id] = {
      description, price: positive(price, `price for ${id}`), unitField, maxUnits,
      surcharges: surcharges.map((entry: unknown) => surcharge(entry, id)),
    };
  }
  const limits = object(raw["limits"]);
  return {
    keyFile,
    queueUrl: origin(raw["queueUrl"], "https://queue.fal.run"),
    restUrl: origin(raw["restUrl"], "https://rest.fal.ai"),
    apiUrl: origin(raw["apiUrl"], "https://api.fal.ai"),
    outputHosts: hosts(raw["outputHosts"], ["fal.media", "fal.run", "fal.ai"]),
    uploadHosts: hosts(raw["uploadHosts"], ["fal.media", "fal.run", "fal.ai"]),
    endpoints,
    limits: {
      perRequestUsd: positive(limits["perRequestUsd"], "limits.perRequestUsd"),
      perDayUsd: positive(limits["perDayUsd"], "limits.perDayUsd"),
      perDayRequests: positive(limits["perDayRequests"], "limits.perDayRequests"),
    },
    maxDownloadBytes: positive(raw["maxDownloadBytes"] ?? RESULT_BYTES, "maxDownloadBytes"),
    maxOutputBytes: positive(raw["maxDownloadBytes"] ?? RESULT_BYTES * OUTPUT_SLOTS, "maxDownloadBytes"),
    maxFiles: positive(raw["maxFiles"] ?? 16, "maxFiles"),
    allowances: parseAllowances(raw["allowances"]),
  };
}

function parseAllowances(value: unknown): Allowance[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError("fal allowances must be a list");
  const list = value.map(allowance);
  if (new Set(list.map((entry) => entry.name)).size !== list.length) throw new TypeError("fal allowance names must be unique");
  return list;
}

export function readConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}

export function hostAllowed(url: URL, allowed: readonly string[]): boolean {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
  if (url.port !== "") return allowed.includes(url.host);
  return allowed.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}
