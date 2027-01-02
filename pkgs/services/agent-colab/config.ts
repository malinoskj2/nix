import { readFileSync } from "node:fs";
import { isObject, object } from "./protocol.ts";

const GIB = 1024 ** 3;

export interface Config {
  loginFile: string;
  project: string;
  apiUrl: string;
  notebookUrl: string;
  tokenUrl: string;
  machineHosts: string[];
  // Compute units an hour, used when Google doesn't report the account's rate.
  gpus: Record<string, number>;
  // Null means no limit.
  unitsPerDay: number | null;
  resultDays: number;
  maxResultBytes: number;
  maxFileBytes: number;
  // Multiplies every wait. Only tests change it.
  pace: number;
}

function positive(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new TypeError(`colab config needs a positive ${name}`);
  return value;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") throw new TypeError(`colab config needs ${name}`);
  return value;
}

export function isLoopback(url: URL): boolean {
  return url.protocol === "http:" && url.hostname === "127.0.0.1";
}

function address(value: unknown, fallback: string): URL {
  const url = new URL(typeof value === "string" ? value : fallback);
  if (url.protocol !== "https:" && !isLoopback(url)) throw new TypeError(`colab config URL ${url.href} must use https`);
  return url;
}

export function parseConfig(value: unknown): Config {
  const raw = object(value);
  if (!isObject(raw["gpus"])) throw new TypeError("colab config needs gpus");
  const gpus: Config["gpus"] = {};
  for (const [gpu, hourly] of Object.entries(raw["gpus"])) {
    if (!/^[A-Z0-9]{2,12}$/.test(gpu)) throw new TypeError(`bad GPU name ${gpu}`);
    gpus[gpu] = positive(hourly, `gpus.${gpu}`);
  }
  const hosts = raw["machineHosts"];
  if (!Array.isArray(hosts) || !hosts.every((host): host is string => typeof host === "string" && /^[a-z0-9.-]+$/.test(host))) {
    throw new TypeError("colab config needs machineHosts");
  }
  return {
    loginFile: text(raw["loginFile"], "loginFile"),
    project: text(raw["project"], "project"),
    apiUrl: address(raw["apiUrl"], "https://colaboratory.googleapis.com").origin,
    notebookUrl: address(raw["notebookUrl"], "https://colab.research.google.com").origin,
    tokenUrl: address(raw["tokenUrl"], "https://oauth2.googleapis.com/token").href,
    machineHosts: hosts,
    gpus,
    unitsPerDay: raw["unitsPerDay"] === null ? null : positive(raw["unitsPerDay"], "unitsPerDay"),
    resultDays: positive(raw["resultDays"] ?? 7, "resultDays"),
    maxResultBytes: positive(raw["maxResultBytes"] ?? 20 * GIB, "maxResultBytes"),
    maxFileBytes: positive(raw["maxFileBytes"] ?? 10 * GIB, "maxFileBytes"),
    pace: positive(raw["pace"] ?? 1, "pace"),
  };
}

export function readConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
