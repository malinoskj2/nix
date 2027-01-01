import { readFileSync } from "node:fs";
import { role } from "./apps.ts";
import { array, BOT, int, isObject, object, REPO, string, strings } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export interface BotConfig {
  readonly bot: string;
  readonly name: string;
  readonly slug: string;
  readonly appId?: number;
  readonly installationId?: number;
  readonly botUserId?: number;
  readonly keyFile?: string;
  readonly repos: readonly string[];
}

export interface RequiredCheck {
  readonly name: string;
  readonly appId?: number;
}

export interface Config {
  readonly api: string;
  readonly gitBase: string;
  readonly lfsBase: string;
  readonly ownerUserId?: number;
  readonly ownerLogin: string;
  readonly ownerNames: readonly string[];
  readonly bots: Readonly<Record<string, BotConfig>>;
  readonly evidence?: { readonly repo: string; readonly writer: string };
  readonly pollInterval: number;
  readonly requiredChecks: readonly RequiredCheck[];
  readonly protectedBranches: readonly string[];
  readonly clones: Readonly<Record<string, string>>;
}

function repos(value: unknown, label: string): string[] {
  const list = strings(value);
  for (const repo of list) if (!REPO.test(repo)) throw new Error(`bad repository ${JSON.stringify(repo)} in ${label}`);
  return list;
}

function positive(entry: JsonObject, key: string): Record<string, number> {
  const value = int(entry[key]);
  return value !== undefined && value > 0 ? { [key]: value } : {};
}

function parseBot(bot: string, value: unknown): BotConfig {
  if (!BOT.test(bot)) throw new Error(`bad bot name ${JSON.stringify(bot)}`);
  const known = role(bot);
  if (known === undefined) throw new Error(`${bot} has no role in the GitHub broker`);
  const entry = object(value);
  const keyFile = string(entry["keyFile"]);
  return {
    bot,
    name: known.name,
    slug: string(entry["slug"]) || known.manifest.name,
    ...positive(entry, "appId"),
    ...positive(entry, "installationId"),
    ...positive(entry, "botUserId"),
    ...(keyFile === "" ? {} : { keyFile }),
    repos: repos(entry["repos"], `bots.${bot}.repos`),
  };
}

function parseCheck(value: unknown): RequiredCheck {
  const entry = typeof value === "string" ? { name: value } : object(value);
  const name = string(entry["name"]);
  if (!/^[\w ./:-]{1,100}$/.test(name)) throw new Error(`bad required check ${JSON.stringify(value)}`);
  return { name, ...positive(entry, "appId") };
}

// A check counts only from the App that owns it: a bot's check from that bot's App, anything else
// from the App ID configured with it. An unbound check resolves to no App and never passes.
export function checkApp(config: Config, check: RequiredCheck): number | undefined {
  if (check.appId !== undefined) return check.appId;
  const owner = Object.values(config.bots).find((bot) => role(bot.bot)?.check === check.name);
  return owner?.appId;
}

function parseClones(value: unknown): Record<string, string> {
  const clones: Record<string, string> = {};
  for (const [repo, path] of Object.entries(object(value))) {
    if (!REPO.test(repo)) throw new Error(`bad repository ${JSON.stringify(repo)} in clones`);
    if (typeof path !== "string" || !path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`clones.${repo} must be an absolute path`);
    }
    clones[repo.toLowerCase()] = path.replace(/\/+$/, "");
  }
  return clones;
}

export function parseConfig(raw: unknown): Config {
  if (!isObject(raw) || !isObject(raw["bots"])) throw new Error("github config needs bots");
  const bots: Record<string, BotConfig> = {};
  for (const [bot, value] of Object.entries(raw["bots"])) bots[bot] = parseBot(bot, value);
  const evidence = object(raw["evidence"]);
  const evidenceRepo = string(evidence["repo"]);
  const writer = string(evidence["writer"]) || "tohru";
  if (evidenceRepo !== "" && (!REPO.test(evidenceRepo) || !Object.hasOwn(bots, writer))) {
    throw new Error("evidence needs owner/name and a configured writer bot");
  }
  const gitBase = string(raw["gitBase"]) || "https://github.com";
  const pollInterval = int(raw["pollInterval"]) ?? 3600;
  const ownerUserId = int(raw["ownerUserId"]);
  return {
    api: string(raw["api"]) || "https://api.github.com",
    gitBase,
    lfsBase: string(raw["lfsBase"]) || gitBase,
    ...(ownerUserId !== undefined && ownerUserId > 0 ? { ownerUserId } : {}),
    ownerLogin: string(raw["ownerLogin"]) || "malinoskj2",
    ownerNames: strings(raw["ownerNames"]).filter((name) => name.trim().length >= 2),
    bots,
    ...(evidenceRepo === "" ? {} : { evidence: { repo: evidenceRepo, writer } }),
    pollInterval: Math.max(0, pollInterval),
    requiredChecks: array(raw["requiredChecks"]).map(parseCheck),
    protectedBranches: strings(raw["protectedBranches"]),
    clones: parseClones(raw["clones"]),
  };
}

export function readConfig(path: string): Config {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parseConfig(raw);
}

export function hasRepo(bot: BotConfig, repo: string): string | undefined {
  return bot.repos.find((entry) => entry.toLowerCase() === repo.toLowerCase());
}
