import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { int, isObject, object, objects, string, strings } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

const MAX_SEEN = 20_000;
const MAX_PUSHED = 500;
export const MAX_QUEUE = 500;

export interface Event extends JsonObject {
  readonly id: string;
  readonly repo: string;
  readonly kind: string;
  readonly at: string;
}

export interface RepoCursor {
  since?: string;
  etags: Record<string, string>;
  lastPoll?: number;
}

interface Data {
  repos: Record<string, RepoCursor>;
  queues: Record<string, Event[]>;
  seen: string[];
  issues: Record<string, number>;
  links: Record<string, string>;
  synced: Record<string, SyncRecord>;
  pushed: Record<string, string[]>;
}

// What `issue sync` last mirrored for an item: every event up to `cursor`, and the digest of the
// snapshot it finished, which is absent while events are still waiting for a later run.
export interface SyncRecord {
  cursor: number;
  digest?: string;
}

function syncOf(value: unknown): SyncRecord | undefined {
  const raw = object(value);
  const cursor = int(raw["cursor"]);
  const digest = string(raw["digest"]);
  return cursor === undefined ? undefined : { cursor, ...(digest === "" ? {} : { digest }) };
}

function mapValues<T>(value: unknown, parse: (entry: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, entry] of Object.entries(object(value))) {
    const parsed = parse(entry);
    if (parsed !== undefined) out[key] = parsed;
  }
  return out;
}

function cursorOf(value: unknown): RepoCursor {
  const raw = object(value);
  const since = string(raw["since"]);
  const lastPoll = int(raw["lastPoll"]);
  return {
    ...(since === "" ? {} : { since }),
    etags: mapValues(raw["etags"], (etag) => (typeof etag === "string" ? etag : undefined)),
    ...(lastPoll === undefined ? {} : { lastPoll }),
  };
}

function eventOf(raw: JsonObject): Event | undefined {
  const id = string(raw["id"]);
  const repo = string(raw["repo"]);
  const kind = string(raw["kind"]);
  const at = string(raw["at"]);
  return id === "" || repo === "" || kind === "" ? undefined : { ...raw, id, repo, kind, at };
}

function load(path: string): Data {
  let raw: JsonObject = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isObject(parsed)) raw = parsed;
  } catch (error) {
    if (!(isObject(error) && error["code"] === "ENOENT")) throw error;
  }
  return {
    repos: mapValues(raw["repos"], cursorOf),
    queues: mapValues(raw["queues"], (queue) => objects(queue).map(eventOf).filter((event) => event !== undefined)),
    seen: strings(raw["seen"]),
    issues: mapValues(raw["issues"], int),
    links: mapValues(raw["links"], (repo) => (typeof repo === "string" ? repo : undefined)),
    synced: mapValues(raw["synced"], syncOf),
    pushed: mapValues(raw["pushed"], strings),
  };
}

export class State {
  private readonly path: string;
  private readonly data: Data;
  private readonly seenSet: Set<string>;

  constructor(path: string) {
    this.path = path;
    this.data = load(path);
    this.seenSet = new Set(this.data.seen);
  }

  save(): void {
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
    const fd = openSync(temporary, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, this.path);
  }

  cursor(repo: string): RepoCursor {
    const key = repo.toLowerCase();
    this.data.repos[key] ??= { etags: {} };
    return this.data.repos[key];
  }

  queue(bot: string): Event[] {
    return this.data.queues[bot] ?? [];
  }

  // Returns false for an event already delivered, so a re-fetched object never queues twice.
  enqueue(bots: readonly string[], event: Event): boolean {
    if (this.seenSet.has(event.id)) return false;
    this.seenSet.add(event.id);
    this.data.seen.push(event.id);
    if (this.data.seen.length > MAX_SEEN) {
      for (const old of this.data.seen.splice(0, this.data.seen.length - MAX_SEEN)) this.seenSet.delete(old);
    }
    for (const bot of bots) {
      const queue = (this.data.queues[bot] ??= []);
      queue.push(event);
      if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    }
    return true;
  }

  ack(bot: string, ids: readonly string[]): number {
    const queue = this.queue(bot);
    const remove = new Set(ids);
    const kept = queue.filter((event) => !remove.has(event.id));
    this.data.queues[bot] = kept;
    return queue.length - kept.length;
  }

  issue(repo: string, item: string): number | undefined {
    return this.data.issues[`${repo.toLowerCase()}#${item}`];
  }

  setIssue(repo: string, item: string, number: number): void {
    this.data.issues[`${repo.toLowerCase()}#${item}`] = number;
  }

  // An item belongs to one repository; the link is what `issue sync --all` walks.
  linkedRepo(item: string): string | undefined {
    return this.data.links[item];
  }

  link(item: string, repo: string): void {
    this.data.links[item] = repo;
  }

  links(): { item: string; repo: string; digest?: string }[] {
    return Object.entries(this.data.links).map(([item, repo]) => {
      const digest = this.synced(repo, item)?.digest;
      return { item, repo, ...(digest === undefined ? {} : { digest }) };
    });
  }

  synced(repo: string, item: string): SyncRecord | undefined {
    return this.data.synced[`${repo.toLowerCase()}#${item}`];
  }

  setSynced(repo: string, item: string, record: SyncRecord): void {
    this.data.synced[`${repo.toLowerCase()}#${item}`] = record;
  }

  pushed(repo: string, sha: string): boolean {
    return (this.data.pushed[repo.toLowerCase()] ?? []).includes(sha);
  }

  recordPush(repo: string, sha: string): void {
    const list = (this.data.pushed[repo.toLowerCase()] ??= []);
    if (!list.includes(sha)) list.push(sha);
    if (list.length > MAX_PUSHED) list.splice(0, list.length - MAX_PUSHED);
  }
}
