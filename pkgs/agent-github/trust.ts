import { int, isObject, object, objects, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export const GO_LABEL = "agent:go";

export interface Actor {
  readonly type: string;
  readonly id?: number;
  readonly login: string;
}

export interface TrustedApp {
  readonly bot: string;
  readonly appId?: number;
  readonly botUserId?: number;
}

export interface Allowlist {
  readonly ownerUserId?: number;
  readonly apps: readonly TrustedApp[];
}

export type Who =
  | { readonly level: "owner" }
  | { readonly level: "bot"; readonly bot: string }
  | { readonly level: "untrusted" };

export const UNTRUSTED: Who = { level: "untrusted" };

export function actor(value: unknown): Actor | null {
  if (!isObject(value)) return null;
  const id = int(value["databaseId"]) ?? int(value["id"]);
  return {
    type: string(value["__typename"]) || string(value["type"]),
    ...(id === undefined ? {} : { id }),
    login: string(value["login"]),
  };
}

// Logins can be renamed and reused, so only numeric IDs decide; viaAppId comes from REST's
// performed_via_github_app when GitHub reports it.
export function classify(who: Actor | null, allow: Allowlist, viaAppId?: number): Who {
  if (who?.id === undefined) return UNTRUSTED;
  if (who.type === "User" && allow.ownerUserId !== undefined && who.id === allow.ownerUserId) return { level: "owner" };
  if (who.type === "Bot") {
    const app = allow.apps.find((entry) => entry.botUserId !== undefined && entry.botUserId === who.id);
    if (app === undefined) return UNTRUSTED;
    if (viaAppId !== undefined && viaAppId !== app.appId) return UNTRUSTED;
    return { level: "bot", bot: app.bot };
  }
  return UNTRUSTED;
}

function rank(who: Who): number {
  return who.level === "owner" ? 2 : who.level === "bot" ? 1 : 0;
}

export function weakest(...levels: readonly Who[]): Who {
  let result: Who = levels[0] ?? UNTRUSTED;
  for (const who of levels.slice(1)) if (rank(who) < rank(result)) result = who;
  return result;
}

export interface Content {
  readonly author: Actor | null;
  readonly editors: readonly (Actor | null)[];
  readonly viaAppId?: number;
}

// A trusted body edited by anyone weaker drops to that editor's level, never half-trusted.
export function judge(content: Content, allow: Allowlist): Who {
  const author = classify(content.author, allow, content.viaAppId);
  return weakest(author, ...content.editors.map((editor) => classify(editor, allow)));
}

// A history GitHub cut short, or one with entries it wouldn't show, can't vouch for anything, so it is
// whole only when pageInfo says there is nothing more and every entry is an object.
export function history(connection: unknown): JsonObject[] | undefined {
  if (!isObject(connection) || object(connection["pageInfo"])["hasNextPage"] !== false) return undefined;
  const nodes = connection["nodes"];
  if (!Array.isArray(nodes) || !nodes.every(isObject)) return undefined;
  return nodes;
}

export function contentOf(node: JsonObject, viaAppId?: number): Content {
  const edits = history(node["userContentEdits"]);
  const editors = edits === undefined ? [null] : edits.map((edit) => actor(edit["editor"]));
  if (node["editor"] !== null && node["editor"] !== undefined) editors.push(actor(node["editor"]));
  return { author: actor(node["author"]), editors, ...(viaAppId === undefined ? {} : { viaAppId }) };
}

export function titleTrusted(node: JsonObject, allow: Allowlist, author: Who): Who {
  const items = history(node["timelineItems"]);
  if (items === undefined) return UNTRUSTED;
  const renames = items.filter((item) => item["__typename"] === "RenamedTitleEvent");
  return weakest(author, ...renames.map((item) => classify(actor(item["actor"]), allow)));
}

export function labels(node: JsonObject): string[] {
  return objects(object(node["labels"])["nodes"]).map((label) => string(label["name"])).filter(Boolean);
}

// The owner authorises work on someone else's issue by adding agent:go; a label anyone else adds counts for nothing.
export function ownerAuthorized(node: JsonObject, allow: Allowlist): boolean {
  const items = history(node["timelineItems"]);
  if (items === undefined || !labels(node).includes(GO_LABEL)) return false;
  let authorized = false;
  for (const item of items) {
    const name = string(object(item["label"])["name"]);
    if (name !== GO_LABEL) continue;
    if (item["__typename"] === "LabeledEvent") authorized = classify(actor(item["actor"]), allow).level === "owner";
    if (item["__typename"] === "UnlabeledEvent") authorized = false;
  }
  return authorized;
}

export function isFork(node: JsonObject): boolean {
  if (node["isCrossRepository"] === true) return true;
  const head = int(object(node["headRepository"])["databaseId"]);
  const base = int(object(node["baseRepository"])["databaseId"]);
  return head === undefined || base === undefined || head !== base;
}

const MENTION = /^\/(tohru|kanna|elma|lucoa|chad)\b/gim;

// Plain-text /name lines route owner instructions; @name would notify an unrelated GitHub user.
export function addressed(text: string): string[] {
  const bots = new Set<string>();
  for (const match of text.matchAll(MENTION)) if (match[1] !== undefined) bots.add(match[1].toLowerCase());
  return [...bots];
}
