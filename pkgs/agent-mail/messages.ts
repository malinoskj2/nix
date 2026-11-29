import { characters, clip, integer, object, objects, Refused, string, truthy } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import type { Jmap, Roles } from "./jmap.ts";
import { senderMatches } from "./grants.ts";
import type { State } from "./state.ts";

export const MAX_TEXT = 256 * 1024;
export const MAX_SUBJECT = 300;
const MAX_LIST = 50;
const EMAIL_ID = /^[\w-]{1,255}$/;
const SUMMARY = ["id", "threadId", "receivedAt", "from", "to", "cc", "subject", "keywords", "headers", "preview"];

function addressesOf(field: unknown): string[] {
  return objects(field).flatMap(({ email }) => typeof email === "string" ? [email.toLowerCase()] : []);
}

export function headerValues(email: JsonObject, name: string): string[] {
  return objects(email["headers"]).filter((header) => string(header["name"]).toLowerCase() === name.toLowerCase())
    .map((header) => string(header["value"]));
}

export function messageIds(text: string): string[] {
  return [...new Set([...text.matchAll(/<([^<>\s]+)>/g)].map((match) => match[1] ?? ""))];
}

function fastmailAuthentication(email: JsonObject): string[] {
  const run: string[] = [];
  for (const header of objects(email["headers"])) {
    if (string(header["name"]).toLowerCase() !== "authentication-results") {
      if (run.length) break;
      continue;
    }
    const value = string(header["value"]);
    const service = value.split(";", 1)[0]?.trim().toLowerCase();
    if (service?.endsWith(".messagingengine.com") !== true) return [];
    run.push(value);
  }
  return run;
}

function authenticated(email: JsonObject, sender: string): boolean {
  const domain = sender.slice(sender.lastIndexOf("@") + 1);
  for (const value of fastmailAuthentication(email)) {
    for (const method of value.split(";")) {
      const text = method.trim().replaceAll(/\s+/g, " ").toLowerCase();
      const match = /^dmarc=pass\b.+\bheader\.from=([a-z0-9.-]+)/.exec(text)
        ?? /^dkim=pass\b.+\bheader\.d=([a-z0-9.-]+)/.exec(text);
      if (match?.[1] === domain) return true;
    }
  }
  return false;
}

function addressedTo(email: JsonObject, me: string): boolean {
  return addressesOf(email["to"]).includes(me) || addressesOf(email["cc"]).includes(me)
    || headerValues(email, "X-Delivered-to")[0]?.trim().toLowerCase() === me;
}

function hiddenBoxes({ drafts, sent, trash }: Roles): string[] {
  return trash === undefined ? [drafts, sent] : [drafts, sent, trash];
}

type Trust =
  | { trust: "expected"; grant: string; purpose: string; authenticated: boolean }
  | { trust: "untrusted"; authenticated: boolean };

export class Messages {
  private readonly state: State;
  private readonly jmap: Jmap;
  private readonly log: Log;

  constructor(state: State, jmap: Jmap, log: Log) {
    this.state = state;
    this.jmap = jmap;
    this.log = log;
  }

  private classify(agent: string, email: JsonObject): Trust {
    const sender = addressesOf(email["from"])[0] ?? "";
    const refs = new Set(messageIds([...headerValues(email, "In-Reply-To"), ...headerValues(email, "References")].join(" ")));
    const received = string(email["receivedAt"]);
    const auth = sender !== "" && authenticated(email, sender);
    for (const grant of this.state.live(agent)) {
      if (received && received < grant.createdIso) continue;
      const reply = grant.messageIds.some((id) => refs.has(id)) && senderMatches(sender, [...grant.to, ...grant.from]);
      if (reply || (auth && senderMatches(sender, grant.from))) {
        return { trust: "expected", grant: grant.id, purpose: grant.purpose, authenticated: auth };
      }
    }
    return { trust: "untrusted", authenticated: auth };
  }

  private summary(agent: string, email: JsonObject) {
    return {
      id: email["id"],
      threadId: email["threadId"] ?? null,
      receivedAt: email["receivedAt"] ?? null,
      from: addressesOf(email["from"]),
      fromName: objects(email["from"])[0]?.["name"] ?? null,
      to: addressesOf(email["to"]),
      cc: addressesOf(email["cc"]),
      subject: clip(email["subject"], MAX_SUBJECT),
      messageId: messageIds(headerValues(email, "Message-ID").join(" "))[0] ?? null,
      new: !Object.hasOwn(object(email["keywords"]), `agentmail-seen-${agent}`),
      ...this.classify(agent, email),
    };
  }

  async list(agent: string, me: string, request: JsonObject): Promise<JsonObject> {
    const { limit = 20 } = request;
    if (!integer(limit, 1, MAX_LIST)) throw new Refused(`limit must be 1 to ${MAX_LIST}`);
    const excluded = hiddenBoxes(await this.jmap.roles());
    const conditions: JsonObject[] = [
      { inMailboxOtherThan: excluded },
      { operator: "OR", conditions: [{ to: me }, { cc: me }, { header: ["X-Delivered-to", me] }] },
    ];
    if (truthy(request["new"])) conditions.push({ notKeyword: `agentmail-seen-${agent}` });
    const reply = await this.jmap.call(
      ["Email/query", {
        filter: { operator: "AND", conditions },
        sort: [{ property: "receivedAt", isAscending: false }],
        limit: Math.min(limit * 3, 150),
      }, "q"],
      ["Email/get", { "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: SUMMARY }, "g"],
    );
    const items = objects(reply.get("g")["list"]).filter((email) => addressedTo(email, me)).slice(0, limit)
      .map((email) => this.summary(agent, email));
    this.log({
      event: "list", agent, n: items.length,
      items: items.map((item) => ({ from: item.from[0] ?? "", subject: clip(item.subject, 120) })),
    });
    return { ok: true, address: me, messages: items };
  }

  async fetch(me: string, id: unknown, kind: "summary" | "body"): Promise<JsonObject> {
    const body = kind === "body";
    if (typeof id !== "string" || !EMAIL_ID.test(id)) throw new Refused("bad message id");
    const properties = [...SUMMARY, "mailboxIds", ...(body ? ["textBody", "bodyValues"] : [])];
    const args = { ids: [id], properties, ...(body ? { fetchTextBodyValues: true, maxBodyValueBytes: MAX_TEXT } : {}) };
    const found = objects((await this.jmap.call(["Email/get", args, "g"])).get("g")["list"])[0];
    const hidden = hiddenBoxes(await this.jmap.roles());
    if (!found || !addressedTo(found, me) || !Object.keys(object(found["mailboxIds"])).some((box) => !hidden.includes(box))) {
      throw new Refused("no such message in this agent's mail");
    }
    return found;
  }

  async get(agent: string, me: string, request: JsonObject): Promise<JsonObject> {
    const email = await this.fetch(me, request["id"], "body");
    const parts = objects(email["textBody"]);
    const values = object(email["bodyValues"]);
    const bodies = parts.map((part) => object(values[string(part["partId"])]));
    const text = bodies.map((body) => string(body["value"])).join("\n");
    const truncated = bodies.some((body) => Boolean(body["isTruncated"]));
    const html = parts.length > 0 && parts.every((part) => part["type"] === "text/html");
    await this.jmap.call(["Email/set", { update: { [string(email["id"])]: { [`keywords/agentmail-seen-${agent}`]: true } } }, "k"]);
    const item = this.summary(agent, email);
    this.log({
      event: "read", agent, id: item.id, counterpart: item.from[0] ?? "", subject: clip(item.subject), trust: item.trust,
    });
    return { ok: true, message: { ...item, bodyType: html ? "html" : "text", body: characters(text, MAX_TEXT), truncated } };
  }
}
