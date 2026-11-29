import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isObject, parseJson, Refused } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export interface Grant {
  id: string;
  agent: string;
  purpose: string;
  to: string[];
  from: string[];
  created: number;
  createdIso: string;
  expires: number;
  expiresIso: string;
  maxSends: number;
  sends: number;
  messageIds: string[];
  revoked?: boolean;
}

export interface SendRecord {
  agent: string;
  ts: number;
  messageId: string;
  grant: string | null;
  status: "pending" | "uncertain" | "sent";
  to: string[];
  subject: string;
  emailId?: string | null;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function isGrant(value: unknown): value is Grant {
  if (!isObject(value)) return false;
  const { id, agent, purpose, to, from, created, createdIso, expires, expiresIso, maxSends, sends, messageIds, revoked } =
    value;
  return typeof id === "string" && typeof agent === "string" && typeof purpose === "string"
    && stringArray(to) && stringArray(from) && typeof created === "number" && typeof createdIso === "string"
    && typeof expires === "number" && typeof expiresIso === "string" && typeof maxSends === "number"
    && typeof sends === "number" && stringArray(messageIds) && (revoked === undefined || typeof revoked === "boolean");
}

function isSend(value: unknown): value is SendRecord {
  if (!isObject(value)) return false;
  const { agent, ts, messageId, grant, status, to, subject, emailId } = value;
  return typeof agent === "string" && typeof ts === "number" && typeof messageId === "string"
    && (grant === null || typeof grant === "string") && (status === "pending" || status === "uncertain" || status === "sent")
    && stringArray(to) && typeof subject === "string" && (emailId == null || typeof emailId === "string");
}

function readState(path: string): JsonObject {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isObject(error) && error["code"] === "ENOENT") return {};
    throw error;
  }
  const data = parseJson(text);
  if (!isObject(data)) throw new Error("invalid mail state");
  return data;
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}

export class State {
  readonly path: string;
  readonly grants = new Map<string, Grant>();
  sends: SendRecord[];
  private pending: Promise<unknown> = Promise.resolve();
  private failed = false;

  constructor(path: string) {
    this.path = path;
    const { grants = {}, sends = [] } = readState(path);
    if (!isObject(grants) || !Array.isArray(sends) || !sends.every(isSend)) {
      throw new Error("invalid mail state");
    }
    for (const [id, grant] of Object.entries(grants)) {
      if (!isGrant(grant) || grant.id !== id) throw new Error("invalid mail grant state");
      this.grants.set(id, grant);
    }
    this.sends = sends;
    for (const record of this.sends) {
      if (record.status === "pending") record.status = "uncertain";
    }
  }

  async withLock<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      if (this.failed) throw new Refused("mail state could not be saved; the broker needs to be restarted");
      return operation();
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  save(): void {
    const now = nowSeconds();
    for (const [id, grant] of this.grants) {
      if (grant.expires <= now - 30 * 86400) this.grants.delete(id);
    }
    this.sends = this.sends.filter((record) => record.ts > now - 86400);

    try {
      const temporary = `${this.path}.tmp`;
      const fd = openSync(temporary, "w");
      try {
        writeFileSync(fd, JSON.stringify({ grants: Object.fromEntries(this.grants), sends: this.sends }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.path);
      const directory = openSync(dirname(this.path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch {
      this.failed = true;
      throw new Refused("mail state could not be saved; the broker needs to be restarted");
    }
  }

  live(agent: string, now = nowSeconds()): Grant[] {
    return [...this.grants.values()].filter((grant) => grant.agent === agent && grant.expires > now && !grant.revoked);
  }
}

export function publicGrant({ id, agent, purpose, to, from, expiresIso, maxSends, sends }: Grant): Pick<Grant, "id" | "agent" | "purpose" | "to" | "from" | "expiresIso" | "maxSends" | "sends"> {
  return { id, agent, purpose, to, from, expiresIso, maxSends, sends };
}
