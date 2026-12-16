import { readFileSync } from "node:fs";
import { ENDPOINT, isObject, object } from "./protocol.ts";

export interface Endpoint {
  description: string;
  price: number;
  unitField: string | null;
  maxUnits: number;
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
  maxFiles: number;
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
  if (!Array.isArray(list) || !list.every((host) => typeof host === "string" && /^[a-z0-9.-]+$/.test(host))) {
    throw new TypeError("fal config hosts must be lowercase host names");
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
    const { description = "", price, unitField = null, maxUnits = 1 } = object(entry);
    if (typeof description !== "string" || (unitField !== null && typeof unitField !== "string")) {
      throw new TypeError(`bad fal endpoint ${id}`);
    }
    if (typeof maxUnits !== "number" || !Number.isInteger(maxUnits) || maxUnits < 1) throw new TypeError(`bad maxUnits for ${id}`);
    endpoints[id] = { description, price: positive(price, `price for ${id}`), unitField, maxUnits };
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
    maxDownloadBytes: positive(raw["maxDownloadBytes"] ?? 512 * 1024 * 1024, "maxDownloadBytes"),
    maxFiles: positive(raw["maxFiles"] ?? 16, "maxFiles"),
  };
}

export function readConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}

export function hostAllowed(url: URL, allowed: readonly string[]): boolean {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  return allowed.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}
