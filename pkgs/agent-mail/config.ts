import { readFileSync } from "node:fs";
import { AGENT, isObject, object, parseJson, repr, strings } from "./protocol.ts";

export interface Config {
  agents: Record<string, { name: string }>;
  ownerLocalParts: string[];
  ownerAddresses: string[];
  tokenFile: string;
  domainFile: string;
  session: string;
  limits: { perHour: number; perDay: number; totalPerDay: number };
}

export function readConfig(path: string): Config {
  const raw = parseJson(readFileSync(path, "utf8"));
  if (!isObject(raw) || !isObject(raw["agents"])) throw new Error("mail config needs agents");
  const { tokenFile, domainFile, session = "https://api.fastmail.com/jmap/session" } = raw;
  if (typeof tokenFile !== "string" || typeof domainFile !== "string" || typeof session !== "string") {
    throw new TypeError("mail config needs tokenFile, domainFile and a valid session URL");
  }
  const agents: Config["agents"] = {};
  for (const [agent, entry] of Object.entries(raw["agents"])) {
    if (!AGENT.test(agent)) throw new Error(`bad agent name ${repr(agent)}`);
    const { name } = object(entry);
    if (typeof name !== "string") throw new TypeError(`mail config needs a name for ${agent}`);
    agents[agent] = { name };
  }
  const { perHour = 10, perDay = 40, totalPerDay = 100 } = object(raw["limits"]);
  if (typeof perHour !== "number" || typeof perDay !== "number" || typeof totalPerDay !== "number") {
    throw new TypeError("invalid mail config limits");
  }
  return {
    agents, tokenFile, domainFile, session, limits: { perHour, perDay, totalPerDay },
    ownerLocalParts: strings(raw["ownerLocalParts"]), ownerAddresses: strings(raw["ownerAddresses"]),
  };
}
