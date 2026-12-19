import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isObject, money, Refused } from "./protocol.ts";
import type { Caller } from "./protocol.ts";
import type { Allowance } from "./config.ts";

export type SubmitStatus = "submitting" | "submitted" | "uncertain" | "rejected";

export interface SubmitRecord {
  id: string;
  requestId: string | null;
  endpoint: string;
  inputHash: string;
  cost: number;
  status: SubmitStatus;
  ts: number;
  caller: Caller;
  statusUrl: string | null;
  responseUrl: string | null;
  cancelUrl: string | null;
  lastStatus?: string;
  error?: string;
  allowance?: string;
}

export const RETENTION = 30 * 86400_000;
const STATUSES = new Set(["submitting", "submitted", "uncertain", "rejected"]);

function isRecord(value: unknown): value is SubmitRecord {
  if (!isObject(value)) return false;
  return typeof value["id"] === "string" && (value["requestId"] === null || typeof value["requestId"] === "string")
    && typeof value["endpoint"] === "string" && typeof value["inputHash"] === "string"
    && typeof value["cost"] === "number" && typeof value["ts"] === "number"
    && typeof value["status"] === "string" && STATUSES.has(value["status"]) && isObject(value["caller"])
    && (value["allowance"] === undefined || typeof value["allowance"] === "string");
}

export function covers(allowance: Allowance, caller: Caller): boolean {
  const within = (path: string) => path === allowance.worktree || path.startsWith(`${allowance.worktree}/`);
  return within(caller.root) || within(caller.cwd);
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class Ledger {
  readonly path: string;
  records: SubmitRecord[];
  private pending: Promise<unknown> = Promise.resolve();
  private failed = false;

  constructor(path: string) {
    this.path = path;
    let text: string | null = null;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (!isObject(error) || error["code"] !== "ENOENT") throw error;
    }
    const data: unknown = text === null ? { records: [] } : JSON.parse(text);
    const records = isObject(data) ? data["records"] : undefined;
    if (!Array.isArray(records) || !records.every(isRecord)) throw new Error("invalid fal ledger");
    this.records = records;
    // A submit the broker didn't see answered may have reached fal and been billed.
    for (const record of this.records) {
      if (record.status === "submitting") {
        record.status = "uncertain";
        record.error = "the broker stopped before fal answered";
      }
    }
  }

  async withLock<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      if (this.failed) throw new Refused("the fal ledger could not be saved; the broker needs to be restarted");
      return operation();
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  save(now = Date.now()): void {
    this.records = this.records.filter((record) => record.ts > now - RETENTION);
    try {
      const temporary = `${this.path}.tmp`;
      const fd = openSync(temporary, "w", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ records: this.records }));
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
      throw new Refused("the fal ledger could not be saved; the broker needs to be restarted");
    }
  }

  // Rejected submits never reached a runner; everything else may have been billed.
  spent(day: string): { usd: number; requests: number } {
    let usd = 0;
    let requests = 0;
    for (const record of this.records) {
      if (record.status === "rejected" || utcDay(record.ts) !== day) continue;
      usd += record.cost;
      requests++;
    }
    return { usd: money(usd), requests };
  }

  // What an allowance has used: its own submits, plus any other submit whose self-reported caller
  // was in its worktree. The self-reported part can only raise the total.
  allowanceSpent(allowance: Allowance): { usd: number; requests: number } {
    let usd = 0;
    let requests = 0;
    for (const record of this.records) {
      if (record.status === "rejected" || record.ts < allowance.since) continue;
      if (record.allowance !== allowance.name && !covers(allowance, record.caller)) continue;
      usd += record.cost;
      requests++;
    }
    return { usd: money(usd), requests };
  }

  byRequestId(requestId: string): SubmitRecord | undefined {
    return this.records.find((record) => record.requestId === requestId);
  }

  duplicate(endpoint: string, inputHash: string, now: number): SubmitRecord | undefined {
    return this.records.findLast((record) => record.endpoint === endpoint && record.inputHash === inputHash
      && (record.status === "uncertain" || record.status === "submitting"
        || (record.status === "submitted" && record.ts > now - 86400_000)));
  }
}
