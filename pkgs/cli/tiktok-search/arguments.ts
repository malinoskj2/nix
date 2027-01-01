import { homedir } from "node:os";

import { repr } from "./diagnostics.ts";
import { integer, sorts } from "./records.ts";
import type { Filters } from "./records.ts";

const day = 86_400;
const invalidBounds = "invalid query/date/threshold or bounds (pages 1–100, videos 1–2000, timeout 10–600)";

export interface BrowserOptions {
  readonly query: string;
  readonly maxPages: number;
  readonly maxVideos: number;
  readonly timeout: number;
  readonly headed: boolean;
  readonly noSandbox: boolean;
  readonly profile: string;
}

interface Options extends BrowserOptions, Filters {
  readonly since: string;
  readonly until: string;
  readonly outputDir: string;
}

export class ArgumentError extends Error {}

function isoDate(value: string): string | null {
  const extended = value.replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3");
  if (/^\d{4}-\d{2}-\d{2}$/u.test(extended) && !extended.startsWith("0000")) {
    const parsed = new Date(extended);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(extended)) return extended;
  }

  const week = /^(\d{4})(-?)W(\d{2})(?:\2([1-7]))?$/u.exec(value);
  const year = week?.[1];
  if (!week || year === undefined || year === "0000" || week[0] !== value) return null;
  const start = Date.parse(`${year}-01-04`) / 1000;
  const weekday = new Date(start * 1000).getUTCDay() || 7;
  const monday = start + (1 - weekday + (Number(week[3]) - 1) * 7) * day;
  const thursday = new Date((monday + 3 * day) * 1000);
  if (week[3] === "00" || thursday.getUTCFullYear() !== Number(year)) return null;

  const date = new Date((monday + (Number(week[4] ?? "1") - 1) * day) * 1000).toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/u.test(date) && !date.startsWith("0000") ? date : null;
}

function dateArgument(option: string, value: string): string {
  const parsed = isoDate(value);
  if (parsed === null) throw new ArgumentError(`argument ${option}: invalid fromisoformat value: ${repr(value)}`);
  return parsed;
}

function intArgument(option: string, value: string): bigint {
  const parsed = integer(value);
  if (parsed === null) throw new ArgumentError(`argument ${option}: invalid int value: ${repr(value)}`);
  return parsed;
}

function sortArgument(value: string): Filters["sort"] {
  const sort = sorts.find((candidate) => candidate === value);
  if (!sort) throw new ArgumentError(`argument --sort: invalid choice: ${repr(value)} (choose from ${sorts.map(repr).join(", ")})`);
  return sort;
}

type Option = (value: string) => void;

function looksLikeOption(value: string, options: ReadonlyMap<string, Option | "flag">): boolean {
  if (value.length <= 1 || !value.startsWith("-") || /^-(?:\d+|\d*\.\d+)$/u.test(value)) return false;
  if (!value.includes(" ")) return true;
  const equals = value.indexOf("=");
  const name = equals === -1 ? value : value.slice(0, equals);
  return resolveOption(name, options) !== undefined;
}

function resolveOption(name: string, options: ReadonlyMap<string, Option | "flag">): string | undefined {
  if (options.has(name)) return name;
  if (!name.startsWith("--")) return name.startsWith("-h") ? "--help" : undefined;

  const matches = [...options.keys()].filter((key) => key.startsWith(name));
  if (matches.length > 1) throw new ArgumentError(`ambiguous option: ${name} could match ${matches.join(", ")}`);
  return matches[0];
}

type Token = { readonly kind: "extra" } | { readonly kind: "help" }
  | { readonly kind: "flag"; readonly name: string } | { readonly kind: "option"; readonly usedNext: boolean };

function readFlag(resolved: string, name: string, attached: string | undefined): Token {
  const unexpected = name.startsWith("-h") && name !== "-h" ? name.slice(2) : attached;
  if (unexpected !== undefined) {
    const label = resolved === "--help" ? "-h/--help" : resolved;
    throw new ArgumentError(`argument ${label}: ignored explicit argument ${repr(unexpected)}`);
  }
  return resolved === "--help" ? { kind: "help" } : { kind: "flag", name: resolved };
}

function readOption(token: string, next: string | undefined, options: ReadonlyMap<string, Option | "flag">): Token {
  const equals = token.indexOf("=");
  const name = equals === -1 ? token : token.slice(0, equals);
  const resolved = resolveOption(name, options);
  if (resolved === undefined) return { kind: "extra" };
  const option = options.get(resolved);
  if (option === undefined) return { kind: "extra" };

  const attached = equals === -1 ? undefined : token.slice(equals + 1);
  if (option === "flag") return readFlag(resolved, name, attached);
  const value = attached ?? (next !== undefined && !looksLikeOption(next, options) ? next : undefined);
  if (value === undefined) throw new ArgumentError(`argument ${resolved}: expected one argument`);
  option(value);
  return { kind: "option", usedNext: attached === undefined };
}

function scanArguments(argv: readonly string[], options: ReadonlyMap<string, Option | "flag">): {
  readonly query: string | undefined;
  readonly extras: string[];
  readonly flags: ReadonlySet<string>;
} | "help" {
  let query: string | undefined;
  let skipNext = false;
  const optionsSeen = new Set<string>();
  const extras: string[] = [];

  for (const [index, token] of argv.entries()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === "--") {
      const remaining = query === undefined ? index + 2 : index;
      return { query: query ?? argv[index + 1], extras: extras.concat(argv.slice(remaining)), flags: optionsSeen };
    }
    if (looksLikeOption(token, options)) {
      const parsed = readOption(token, argv[index + 1], options);
      switch (parsed.kind) {
        case "help": return "help";
        case "flag": optionsSeen.add(parsed.name); break;
        case "extra": extras.push(token); break;
        case "option": skipNext = parsed.usedNext; break;
      }
      continue;
    }
    if (query !== undefined) {
      extras.push(token);
      continue;
    }
    query = token;
  }
  return { query, extras, flags: optionsSeen };
}

export function parseArguments(argv: readonly string[]): Options | "help" {
  let since: string | undefined;
  let until: string | undefined;
  let outputDir: string | undefined;
  let minViews = 0n;
  let minLikes = 0n;
  let sort: Filters["sort"] = "views";
  let maxPages = 10n;
  let maxVideos = 200n;
  let timeout = 90n;
  const stateHome = process.env["XDG_STATE_HOME"] ?? `${homedir()}/.local/state`;
  let profile = `${stateHome === "" ? "." : stateHome}/tiktok-search/browser`;

  const options = new Map<string, Option | "flag">([
    ["--help", "flag"],
    ["--since", (value) => { since = dateArgument("--since", value); }],
    ["--until", (value) => { until = dateArgument("--until", value); }],
    ["--min-views", (value) => { minViews = intArgument("--min-views", value); }],
    ["--min-likes", (value) => { minLikes = intArgument("--min-likes", value); }],
    ["--sort", (value) => { sort = sortArgument(value); }],
    ["--max-pages", (value) => { maxPages = intArgument("--max-pages", value); }],
    ["--max-videos", (value) => { maxVideos = intArgument("--max-videos", value); }],
    ["--timeout", (value) => { timeout = intArgument("--timeout", value); }],
    ["--headed", "flag"],
    ["--no-sandbox", "flag"],
    ["--profile", (value) => { profile = value; }],
    ["--output-dir", (value) => { outputDir = value; }],
  ]);
  const scanned = scanArguments(argv, options);
  if (scanned === "help") return "help";
  const { query, extras, flags } = scanned;

  if (query === undefined || since === undefined || until === undefined || outputDir === undefined) {
    const missing = [[query, "query"], [since, "--since"], [until, "--until"], [outputDir, "--output-dir"]];
    const names = missing.filter(([value]) => value === undefined).map(([, name]) => name).join(", ");
    throw new ArgumentError(`the following arguments are required: ${names}`);
  }
  if (extras.length > 0) throw new ArgumentError(`unrecognized arguments: ${extras.join(" ")}`);
  if (!query.trim() || until < since || until === "9999-12-31" || minViews < 0n || minLikes < 0n
    || maxPages < 1n || maxPages > 100n || maxVideos < 1n || maxVideos > 2000n || timeout < 10n || timeout > 600n) {
    throw new ArgumentError(invalidBounds);
  }

  return {
    query, since, until, outputDir: outputDir || ".", minViews, minLikes, sort, profile,
    start: Date.parse(since) / 1000,
    end: Date.parse(until) / 1000 + day,
    maxPages: Number(maxPages), maxVideos: Number(maxVideos), timeout: Number(timeout),
    headed: flags.has("--headed"), noSandbox: flags.has("--no-sandbox"),
  };
}
