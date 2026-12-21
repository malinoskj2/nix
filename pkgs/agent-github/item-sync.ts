import { createHash } from "node:crypto";
import { array, int, isObject, object, objects, Refused, string, strings } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export const STATUSES = ["planned", "in_progress", "waiting", "needs_you", "done", "canceled"] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_LABELS: Readonly<Record<string, string>> = {
  planned: "agent:planned", in_progress: "agent:in-progress", waiting: "agent:waiting", needs_you: "agent:needs-you",
};
const WORDS: Readonly<Record<Status, string>> = {
  planned: "Planned", in_progress: "In progress", waiting: "Waiting", needs_you: "Needs you", done: "Done", canceled: "Canceled",
};
export const MAX_EVENTS = 2000;
const MAX_FIELD = 16 * 1024;

export type Actor = "owner" | "bot" | "orca";

export interface Question {
  readonly prompt: string;
  readonly options: readonly string[];
}

export type ItemEvent =
  | { readonly seq: number; readonly kind: "status"; readonly actor: Actor; readonly from: Status; readonly to: Status; readonly note: string }
  | { readonly seq: number; readonly kind: "comment"; readonly actor: Actor; readonly text: string; readonly answer: boolean; readonly questions: readonly Question[] };

// What `ghbot issue sync` reads from Orca and sends to the broker: only the fields the issue mirrors.
export interface Snapshot {
  readonly number: number;
  readonly title: string;
  readonly description: string;
  readonly doneMeans: string;
  readonly status: Status;
  readonly events: readonly ItemEvent[];
}

function status(value: unknown): Status | undefined {
  const word = value === "working" ? "in_progress" : value;
  return STATUSES.find((entry) => entry === word);
}

function field(value: unknown): string {
  return Array.from(string(value)).slice(0, MAX_FIELD).join("");
}

function actorOf(value: unknown): Actor {
  const kind = string(object(value)["kind"]);
  return kind === "owner" ? "owner" : kind === "bot" ? "bot" : "orca";
}

function seqOf(id: unknown): number | undefined {
  const match = /^e?(\d{1,12})$/.exec(string(id));
  return match === null ? undefined : Number(match[1]);
}

function questionsOf(ask: unknown): Question[] {
  return objects(object(ask)["questions"]).slice(0, 5).map((question) => ({
    prompt: field(question["prompt"]),
    options: objects(question["options"]).slice(0, 8).map((option) => field(option["label"])),
  }));
}

// Reads the events of `orca bot item show --json` (`{ id, kind, actor, data }`): status moves and
// comments, the owner's answers among them; edits, links and snoozes show in the issue body or not at all.
export function eventOf(raw: JsonObject): ItemEvent | undefined {
  const seq = seqOf(raw["id"]);
  if (seq === undefined) return undefined;
  const actor = actorOf(raw["actor"]);
  const data = object(raw["data"]);
  if (raw["kind"] === "status") {
    const from = status(data["from"]);
    const to = status(data["to"]);
    return from === undefined || to === undefined ? undefined : { seq, kind: "status", actor, from, to, note: field(data["note"]) };
  }
  if (raw["kind"] === "commented") {
    return { seq, kind: "comment", actor, text: field(data["text"]), answer: typeof data["answers"] === "string", questions: questionsOf(data["ask"]) };
  }
  return undefined;
}

export function snapshotOf(item: JsonObject, events: readonly JsonObject[]): Snapshot {
  const number = int(item["number"]);
  const itemStatus = status(item["status"]);
  if (number === undefined || number <= 0 || itemStatus === undefined) throw new Refused("Orca's item has no number or a status this ghbot doesn't know");
  return {
    number, title: field(item["title"]), description: field(item["description"]), doneMeans: field(item["doneMeans"]), status: itemStatus,
    events: events.map(eventOf).filter((event) => event !== undefined).sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS),
  };
}

// The broker reads a snapshot from the client as untrusted input and keeps only well-formed fields.
export function parseSnapshot(value: unknown): Snapshot {
  if (!isObject(value)) throw new Refused("snapshot is missing");
  const number = int(value["number"]);
  const snapshotStatus = status(value["status"]);
  if (number === undefined || number <= 0 || snapshotStatus === undefined) throw new Refused("snapshot needs the item's number and status");
  const raw = array(value["events"]);
  if (raw.length > MAX_EVENTS) throw new Refused(`snapshot has over ${MAX_EVENTS} events`);
  const events: ItemEvent[] = [];
  for (const entry of objects(raw)) {
    const seq = int(entry["seq"]);
    if (seq === undefined || seq <= 0) throw new Refused("each event needs a positive seq");
    const actor = actorOf({ kind: entry["actor"] });
    if (entry["kind"] === "status") {
      const from = status(entry["from"]);
      const to = status(entry["to"]);
      if (from === undefined || to === undefined) throw new Refused("a status event needs from and to");
      events.push({ seq, kind: "status", actor, from, to, note: field(entry["note"]) });
    } else if (entry["kind"] === "comment") {
      const questions = objects(entry["questions"]).slice(0, 5).map((question) => ({
        prompt: field(question["prompt"]), options: strings(question["options"]).slice(0, 8).map(field),
      }));
      events.push({ seq, kind: "comment", actor, text: field(entry["text"]), answer: entry["answer"] === true, questions });
    } else {
      throw new Refused("events are status or comment");
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return {
    number, title: field(value["title"]), description: field(value["description"]), doneMeans: field(value["doneMeans"]),
    status: snapshotStatus, events,
  };
}

// Client and broker hash the same canonical form, so `--check` can tell a changed item without GitHub.
export function digest(snapshot: Snapshot): string {
  return createHash("sha256").update(JSON.stringify(parseSnapshot(snapshot))).digest("hex");
}

export function statusWord(value: Status): string {
  return WORDS[value];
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

// Mirrored text is quoted so a line can't read as a `/bot` routing line, and @mentions are put in code so
// they notify nobody.
export function quote(text: string): string {
  return text.trim().replaceAll(/(^|[^\w`])@([\w-]+)/g, "$1`@$2`").split("\n").map((line) => `> ${line}`).join("\n");
}

const WHO: Readonly<Record<Actor, string>> = { owner: "the owner", bot: "the agent", orca: "Orca" };

// `redact` returns the text with private details replaced; a question's options are mirrored only when
// none of them needed it, since they are the agent's internal choices.
export function eventComment(event: ItemEvent, redact: (text: string) => string): string | undefined {
  if (event.kind === "status") {
    const line = `**Status:** ${statusWord(event.from)} → ${statusWord(event.to)} (by ${WHO[event.actor]})`;
    return event.note.trim() === "" ? line : `${line}\n\n${quote(redact(event.note))}`;
  }
  const text = redact(event.text);
  const heading = event.actor === "owner" ? (event.answer ? "**Owner decision:**" : "**Owner comment:**") : `**Comment from ${WHO[event.actor]}:**`;
  const parts: string[] = [];
  if (text.trim() !== "") parts.push(`${heading}\n\n${quote(text)}`);
  if (event.questions.length > 0) parts.push(["**Asked the owner:**", ...event.questions.flatMap((question) => questionLines(question, redact))].join("\n"));
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

function inline(text: string): string {
  return text.replaceAll("\n", " ").replaceAll(/(^|[^\w`])@([\w-]+)/g, "$1`@$2`");
}

function questionLines(question: Question, redact: (text: string) => string): string[] {
  const lines = [`- ${inline(redact(question.prompt))}`];
  if (question.options.every((option) => redact(option) === option)) lines.push(...question.options.map((option) => `  - ${inline(option)}`));
  return lines;
}
