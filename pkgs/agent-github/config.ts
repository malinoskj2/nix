import { readFileSync } from "node:fs";
import { role } from "./apps.ts";
import { BOT, int, isObject, object, REPO, string, strings } from "./protocol.ts";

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

export interface Config {
  readonly api: string;
  readonly gitBase: string;
  readonly ownerUserId?: number;
  readonly ownerLogin: string;
  readonly bots: Readonly<Record<string, BotConfig>>;
  readonly evidence?: { readonly repo: string; readonly writer: string };
  readonly pollInterval: number;
  readonly requiredChecks: readonly string[];
  readonly protectedBranches: readonly string[];
}

function repos(value: unknown, label: string): string[] {
  const list = strings(value);
  for (const repo of list) if (!REPO.test(repo)) throw new Error(`bad repository ${JSON.stringify(repo)} in ${label}`);
  return list;
}

export function parseConfig(raw: unknown): Config {
  if (!isObject(raw) || !isObject(raw["bots"])) throw new Error("github config needs bots");
  const bots: Record<string, BotConfig> = {};
  for (const [bot, value] of Object.entries(raw["bots"])) {
    if (!BOT.test(bot)) throw new Error(`bad bot name ${JSON.stringify(bot)}`);
    const known = role(bot);
    if (known === undefined) throw new Error(`${bot} has no role in the GitHub broker`);
    const entry = object(value);
    const keyFile = string(entry["keyFile"]);
    bots[bot] = {
      bot,
      name: known.name,
      slug: string(entry["slug"]) || `${bot}-bot`,
      ...(int(entry["appId"]) ? { appId: int(entry["appId"]) } : {}),
      ...(int(entry["installationId"]) ? { installationId: int(entry["installationId"]) } : {}),
      ...(int(entry["botUserId"]) ? { botUserId: int(entry["botUserId"]) } : {}),
      ...(keyFile ? { keyFile } : {}),
      repos: repos(entry["repos"], `bots.${bot}.repos`),
    };
  }
  const evidence = object(raw["evidence"]);
  const evidenceRepo = string(evidence["repo"]);
  const writer = string(evidence["writer"]) || "tohru";
  if (evidenceRepo && (!REPO.test(evidenceRepo) || !Object.hasOwn(bots, writer))) {
    throw new Error("evidence needs owner/name and a configured writer bot");
  }
  const pollInterval = int(raw["pollInterval"]) ?? 3600;
  const ownerUserId = int(raw["ownerUserId"]);
  return {
    api: string(raw["api"]) || "https://api.github.com",
    gitBase: string(raw["gitBase"]) || "https://github.com",
    ...(ownerUserId ? { ownerUserId } : {}),
    ownerLogin: string(raw["ownerLogin"]) || "malinoskj2",
    bots,
    ...(evidenceRepo ? { evidence: { repo: evidenceRepo, writer } } : {}),
    pollInterval: Math.max(0, pollInterval),
    requiredChecks: strings(raw["requiredChecks"]),
    protectedBranches: strings(raw["protectedBranches"]),
  };
}

export function readConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}

export function hasRepo(bot: BotConfig, repo: string): string | undefined {
  return bot.repos.find((entry) => entry.toLowerCase() === repo.toLowerCase());
}
