import { randomBytes } from "node:crypto";
import { clip, DOMAIN, truthy, integer, repr, Refused, characters } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import { nowSeconds, publicGrant } from "./state.ts";
import type { Grant, State } from "./state.ts";

const ADDRESS = /^[a-z0-9!#$%&'*+/=?^_\x60{|}~.-]{1,64}@([a-z0-9.-]{1,253})$/;
const GRANT_ID = /^[0-9a-f]{12}$/;

function address(value: unknown): string {
  if (typeof value !== "string") throw new Refused("an address must be a string");
  const text = value.trim().toLowerCase();
  const domain = ADDRESS.exec(text)?.[1];
  if (domain === undefined || !DOMAIN.test(domain)) throw new Refused(`not a plain email address: ${repr(clip(value, 100))}`);
  return text;
}

function senderPattern(value: unknown): string {
  if (typeof value === "string" && value.startsWith("@")) {
    const domain = value.slice(1).trim().toLowerCase();
    if (!DOMAIN.test(domain)) throw new Refused(`not a domain: ${repr(clip(value, 100))}`);
    return `@${domain}`;
  }
  return address(value);
}

export function addresses(value: unknown, parse = address): string[] {
  if (value == null || value === "" || value === false || value === 0) return [];
  if (typeof value === "string") return Array.from(value, parse);
  if (!Array.isArray(value)) throw new TypeError("expected an address list");
  return value.map(parse);
}

export function senderMatches(sender: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => pattern.startsWith("@") ? sender.endsWith(pattern) : sender === pattern);
}

interface Limits {
  perHour?: number;
  perDay?: number;
  totalPerDay?: number;
}

export function admitSend({ state, agent, recipients, grantId, owners, limits }: {
  state: State;
  agent: string;
  recipients: string[];
  grantId: unknown;
  owners: Set<string>;
  limits: Limits;
}): Grant | undefined {
  let grant: Grant | undefined;
  if (grantId != null) {
    if (typeof grantId !== "string" || !GRANT_ID.test(grantId)) throw new Refused("bad grant id");
    grant = state.live(agent).find(({ id }) => id === grantId);
    if (!grant) throw new Refused(`grant ${grantId} isn't a live grant for ${agent}`);
  }
  const outside = recipients.filter((recipient) => !owners.has(recipient) && !grant?.to.includes(recipient));
  if (outside.length) {
    throw new Refused(
      `sending to ${outside.join(", ")} needs Jesse's OK. Ask him in chat; once he agrees, he (or Tohru on the host, `
        + `at his request in a desktop chat) runs: agent-mail grant --agent ${agent} ${outside.map((recipient) => `--to ${recipient}`).join(" ")
         } --purpose '<why>' --ttl 2h  — then send again with --grant <id>`,
    );
  }
  if (grant && grant.sends >= grant.maxSends) {
    throw new Refused(`grant ${grant.id} has used all ${grant.maxSends} sends`);
  }
  const now = nowSeconds();
  const today = state.sends.filter(({ ts }) => ts > now - 86400);
  const mine = today.filter((record) => record.agent === agent);
  const { perHour = 10, perDay = 40, totalPerDay = 100 } = limits;
  if (mine.filter(({ ts }) => ts > now - 3600).length >= perHour) {
    throw new Refused(`${agent} has sent ${perHour} messages in the last hour; wait before sending more`);
  }
  if (mine.length >= perDay) {
    throw new Refused(`${agent} has sent ${perDay} messages today; wait before sending more`);
  }
  if (today.length >= totalPerDay) {
    throw new Refused(`agents have sent ${totalPerDay} messages today; wait before sending more`);
  }
  return grant;
}

function iso(seconds: number): string {
  return new Date(Math.floor(seconds) * 1000).toISOString().replace(".000Z", "Z");
}

export class Grants {
  private readonly state: State;
  private readonly agents: readonly string[];
  private readonly log: Log;

  constructor(state: State, agents: readonly string[], log: Log) {
    this.state = state;
    this.agents = agents;
    this.log = log;
  }

  list(agents: readonly string[]): { ok: true; grants: ReturnType<typeof publicGrant>[] } {
    return { ok: true, grants: agents.flatMap((agent) => this.state.live(agent)).map(publicGrant) };
  }

  private async create(request: JsonObject) {
    const { agent, purpose } = request;
    if (typeof agent !== "string" || !this.agents.includes(agent)) {
      throw new Refused(`unknown agent ${repr(agent)}; known: ${[...this.agents].sort().join(", ")}`);
    }
    if (typeof purpose !== "string" || !purpose.trim() || characters(purpose, 300) !== purpose) {
      throw new Refused("a grant needs a purpose of at most 300 characters");
    }
    const to = [...new Set(addresses(request["to"]))].sort();
    const from = [...new Set(addresses(request["from"], senderPattern))].sort();
    if (!to.length && !from.length) throw new Refused("a grant needs --to or --from");
    const { ttl = 7200, maxSends = to.length ? 5 : 0 } = request;
    if (!integer(ttl, 60, 7 * 86400)) throw new Refused("ttl must be 60 seconds to 7 days");
    if (!integer(maxSends, 0, 50)) throw new Refused("maxSends must be 0 to 50");
    const now = nowSeconds();
    const id = randomBytes(6).toString("hex");
    const grant: Grant = {
      id, agent, purpose: clip(purpose, 300), to, from,
      created: now, createdIso: iso(now), expires: now + ttl, expiresIso: iso(now + ttl),
      maxSends, sends: 0, messageIds: [],
    };
    await this.state.withLock(() => {
      this.state.grants.set(id, grant);
      this.state.save();
    });
    this.log({ event: "grant", agent, id, to, sender: from, purpose: clip(purpose), ttl });
    return { ok: true, grant: publicGrant(grant) };
  }

  private async revoke(id: unknown) {
    const grant = await this.state.withLock(() => {
      const found = typeof id === "string" ? this.state.grants.get(id) : undefined;
      if (!found) throw new Refused("no such grant");
      found.revoked = true;
      this.state.save();
      return found;
    });
    this.log({ event: "revoke", agent: grant.agent, id });
    return { ok: true };
  }

  control(request: JsonObject): JsonObject | Promise<JsonObject> {
    const { op, agent } = request;
    switch (op) {
      case "grant": return this.create(request);
      case "revoke": return this.revoke(request["id"]);
      case "grants": return this.list(truthy(agent) ? [typeof agent === "string" ? agent : ""] : this.agents);
      default: throw new Refused(`unknown op ${repr(op)}`);
    }
  }
}
