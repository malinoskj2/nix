import { createHash } from "node:crypto";
import { int, isObject, Refused, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export const STATUSES = ["planned", "in_progress", "waiting", "needs_you", "done", "canceled"] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_LABELS: Readonly<Record<string, string>> = {
  planned: "agent:planned", in_progress: "agent:in-progress", waiting: "agent:waiting", needs_you: "agent:needs-you",
};
const MAX_FIELD = 16 * 1024;

// What `ghbot issue sync` reads from Orca and sends to the broker: only the fields the issue shows.
// Item comments, answers and status notes are written for the owner and never reach GitHub.
export interface Snapshot {
  readonly number: number;
  readonly title: string;
  readonly description: string;
  readonly doneMeans: string;
  readonly status: Status;
}

function status(value: unknown): Status | undefined {
  const word = value === "working" ? "in_progress" : value;
  return STATUSES.find((entry) => entry === word);
}

function field(value: unknown): string {
  return Array.from(string(value)).slice(0, MAX_FIELD).join("");
}

export function snapshotOf(item: JsonObject): Snapshot {
  const number = int(item["number"]);
  const itemStatus = status(item["status"]);
  if (number === undefined || number <= 0 || itemStatus === undefined) throw new Refused("Orca's item has no number or a status this ghbot doesn't know");
  return { number, title: field(item["title"]), description: field(item["description"]), doneMeans: field(item["doneMeans"]), status: itemStatus };
}

// The broker reads a snapshot from the client as untrusted input and keeps only well-formed fields.
export function parseSnapshot(value: unknown): Snapshot {
  if (!isObject(value)) throw new Refused("snapshot is missing");
  const number = int(value["number"]);
  const snapshotStatus = status(value["status"]);
  if (number === undefined || number <= 0 || snapshotStatus === undefined) throw new Refused("snapshot needs the item's number and status");
  return {
    number, title: field(value["title"]), description: field(value["description"]), doneMeans: field(value["doneMeans"]), status: snapshotStatus,
  };
}

// Client and broker hash the same canonical form, so `--check` can tell a changed item without GitHub.
export function digest(snapshot: Snapshot): string {
  return createHash("sha256").update(JSON.stringify(parseSnapshot(snapshot))).digest("hex");
}

export interface IssueView {
  readonly title: string;
  readonly body: string;
  readonly label: string | undefined;
  readonly state: "open" | "closed";
  readonly reason: "completed" | "not_planned" | undefined;
}

export function issueView(snapshot: Snapshot): IssueView {
  const parts = [snapshot.description.trim() || "_No task statement yet._"];
  if (snapshot.doneMeans.trim() !== "") parts.push(`**Done means:** ${snapshot.doneMeans.trim()}`);
  const closed = snapshot.status === "done" || snapshot.status === "canceled";
  return {
    title: snapshot.title.trim() || `Orca item ${snapshot.number}`,
    body: parts.join("\n\n"),
    label: STATUS_LABELS[snapshot.status],
    state: closed ? "closed" : "open",
    reason: snapshot.status === "done" ? "completed" : snapshot.status === "canceled" ? "not_planned" : undefined,
  };
}
