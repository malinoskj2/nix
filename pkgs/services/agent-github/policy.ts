import { spawn } from "node:child_process";
import { TextDecoder } from "node:util";
import { role } from "./apps.ts";
import type { Op } from "./apps.ts";
import { isObject, Refused, string } from "./protocol.ts";

export const MAX_TEXT = 64 * 1024;
export const MAX_TITLE = 256;
const LABEL = /^(?:agent:[\da-z-]{1,40}|review:[\da-z-]{1,40}|security|bug)$/;
const SCAN_TIMEOUT = 30_000;
const PRIVATE_ON_PUBLIC: readonly [RegExp, string][] = [
  [/\/home\/jesse\b/, "a host home path"],
  [/(?<![\w.:/-])\/(?:home|Users)\/[\w.-]+\//, "a host home path"],
  [/(?<![\w.+-])(?!git@)[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i, "an email address"],
  [/\borca_session_id:[\w-]+|\b(?:task|ctx|dispatch)_[\da-f]{12}\b/i, "an Orca session or task ID"],
  [/\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "a private address"],
  [/\b192\.168\.\d{1,3}\.\d{1,3}\b/, "a LAN address"],
  [/\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/, "a private address"],
  [/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, "a tailnet address"],
  [/\b169\.254\.\d{1,3}\.\d{1,3}\b/, "a link-local address"],
  [/\b0\.0\.0\.0\b/, "an unspecified address"],
  [/(?<![\w:])::1?(?![\w:])/, "an IPv6 loopback address"],
  [/\bf[cd][\da-f]{2}(?::[\da-f]{0,4}){2,}/i, "a private IPv6 address"],
  [/\bfe[89ab][\da-f](?::[\da-f]{0,4}){2,}/i, "a link-local IPv6 address"],
  [/::ffff:/i, "an IPv4-mapped address"],
  [/\b[\w-]+(?:\.[\w-]+)*\.(?:j34|lan|local|internal|home\.arpa)\b/i, "a home LAN hostname"],
  [/\blocalhost\b/i, "a local address"],
];
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", sol: "/", bsol: "\\", colon: ":", period: ".", num: "#", nbsp: " ",
};

export function allowed(bot: string, op: Op): void {
  if (!(role(bot)?.ops.includes(op) ?? false)) throw new Refused(`${bot} may not ${op}; see docs/agent-github.md for each bot's operations`);
}

// Keeps newlines and tabs; drops other control and format characters, including bidi overrides,
// zero-width joiners, byte order marks and tag characters, which render as nothing on GitHub.
export function strip(text: string): string {
  return text.replaceAll(/\r\n?|[\u2028\u2029]/g, "\n").replaceAll(/[^\P{Cc}\n\t]|\p{Cf}/gu, "");
}

export function clean(text: string, limit: number, label: string): string {
  const stripped = strip(text);
  if (Buffer.byteLength(stripped) > limit) throw new Refused(`${label} is over ${limit} bytes`);
  return stripped;
}

export function title(text: unknown): string {
  const value = typeof text === "string" ? clean(text, MAX_TITLE, "title").replaceAll("\n", " ").trim() : "";
  if (value === "") throw new Refused("title is missing");
  return value;
}

export function body(text: unknown, label = "body"): string {
  const value = typeof text === "string" ? clean(text, MAX_TEXT, label) : "";
  if (value.trim() === "") throw new Refused(`${label} is missing`);
  return value;
}

function decodeEntities(text: string): string {
  return text.replaceAll(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));?/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    const code = decimal === undefined ? hex === undefined ? undefined : Number.parseInt(hex, 16) : Number(decimal);
    if (code !== undefined) return code <= 0x10_ffff ? String.fromCodePoint(code) : whole;
    return NAMED_ENTITIES[(name ?? "").toLowerCase()] ?? whole;
  });
}

function decodePercent(text: string): string {
  return text.replaceAll(/%([\da-f]{2})/gi, (_whole, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

// GitHub renders HTML entities and follows percent-encoded links, so the check also reads the text
// the way a viewer would see it.
export function shadow(text: string): string {
  let value = strip(text).normalize("NFKC");
  for (let round = 0; round < 3; round++) value = strip(decodePercent(decodeEntities(value))).normalize("NFKC");
  return value;
}

const URL_AUTHORITY = /\/\/([^\s/?#"'<>()`\\]+)/g;
const BARE_ADDRESS = /(?<![\w.:[\]])(?:\[[\da-f:.]+\]|[\da-fx]+(?:\.[\da-fx]+){3}|[\da-f]*(?::[\da-f.]*){2,})(?![\w.:[\]])/gi;

function ipv4Class(host: string): string | undefined {
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return undefined;
  const [a = 0, b = 0] = octets;
  if (octets.every((octet) => octet === 0)) return "an unspecified address";
  if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)) return "a private address";
  if (a === 192 && b === 168) return "a LAN address";
  if (a === 100 && b >= 64 && b <= 127) return "a tailnet address";
  if (a === 169 && b === 254) return "a link-local address";
  return undefined;
}

function ipv6Groups(host: string): number[] | undefined {
  const [head = "", tail, extra] = host.split("::");
  if (extra !== undefined) return undefined;
  const part = (text: string) => (text === "" ? [] : text.split(":").map((group) => Number.parseInt(group, 16)));
  const front = part(head);
  const back = tail === undefined ? [] : part(tail);
  if (tail !== undefined && front.length + back.length > 7) return undefined;
  const groups = tail === undefined ? front : [...front, ...Array.from({ length: 8 - front.length - back.length }, () => 0), ...back];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xff_ff) ? groups : undefined;
}

function ipv6Class(host: string): string | undefined {
  const groups = ipv6Groups(host);
  if (groups === undefined) return undefined;
  const [first = 0] = groups;
  if (groups.slice(0, 7).every((group) => group === 0) && (groups[7] ?? 0) <= 1) return "an IPv6 loopback or unspecified address";
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xff_ff) return "an IPv4-mapped address";
  if ((first & 0xfe_00) === 0xfc_00) return "a private IPv6 address";
  if ((first & 0xff_c0) === 0xfe_80) return "a link-local IPv6 address";
  return undefined;
}

// Browsers and GitHub's links resolve 127.1, 0177.0.0.1 and [0:0:0:0:0:0:0:1] to the canonical
// address, so hosts are classified as the WHATWG URL parser reads them, not as they are spelled.
function hostClass(candidate: string): string | undefined {
  const url = `http://${candidate}/`;
  if (!URL.canParse(url)) return undefined;
  const host = new URL(url).hostname;
  if (host.startsWith("[")) return ipv6Class(host.slice(1, -1));
  if (host === "localhost" || host.endsWith(".localhost")) return "a local address";
  if (/\.(?:j34|lan|local|internal|home\.arpa)$/.test(host)) return "a home LAN hostname";
  return ipv4Class(host);
}

function hostCandidates(text: string): string[] {
  const bare = (text.match(BARE_ADDRESS) ?? []).map((address) => (address.includes(":") && !address.startsWith("[") ? `[${address}]` : address));
  return [...Array.from(text.matchAll(URL_AUTHORITY), (match) => match[1] ?? ""), ...bare];
}

// The owner's names and numeric account ID, as whole words; GitHub already shows the repository owner's login.
export interface Owner {
  readonly names: readonly string[];
  readonly userId?: number;
}

function ownerPatterns(owner: Owner): RegExp[] {
  const terms = [...owner.names.filter((name) => name.trim() !== ""), ...(owner.userId === undefined ? [] : [String(owner.userId)])];
  return terms.map((term) => new RegExp(`(?<![\\p{L}\\p{N}_])${term.trim().replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "giu"));
}

// Every issue and pull request is treated as public, whatever the repository's visibility.
export function publicSafe(texts: readonly string[], owner: Owner = { names: [] }): void {
  const personal = ownerPatterns(owner);
  for (const text of texts) {
    const seen = [text, shadow(text)];
    if (personal.some((pattern) => seen.some((value) => value.search(pattern) !== -1))) {
      throw new Refused("the text names the owner or their account; GitHub text never identifies them beyond the repository owner's login");
    }
    for (const [pattern, what] of PRIVATE_ON_PUBLIC) {
      if (seen.some((value) => pattern.test(value))) throw new Refused(`the text contains ${what}, which never goes to a public repository`);
    }
    for (const candidate of seen.flatMap(hostCandidates)) {
      const what = hostClass(candidate);
      if (what !== undefined) throw new Refused(`the text contains ${what}, which never goes to a public repository`);
    }
  }
}

const REDACTED = "[redacted]";
const HOST_PATH = /(?<![\w.:/-])(?:~\/|\/(?:home|nix|run|tmp|var|etc|mnt|opt|root|srv|proc|sys|usr|dev|media|Users)(?=\/|\b))[^\s"'`<>()[\]{}]*/g;
const ORCA_IDS: readonly RegExp[] = [
  /\borca_session_id:[\w-]+/gi,
  /\b(?:task|ctx|dispatch|chat|session|msg|item|run|automation)_[\da-z]{6,}\b/gi,
  /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi,
];
const URL_TEXT = /\b[a-z][\w+.-]*:\/\/[^\s"'<>()`]+/gi;

// Item text is written for the owner, not for GitHub: host paths, private and LAN addresses, home
// hostnames, email addresses, the owner's names and Orca's chat, dispatch and task IDs are replaced.
export function redact(text: string, owner: Owner = { names: [] }): string {
  let value = strip(text).replaceAll(URL_TEXT, (url) => {
    const authority = /^[^:]+:\/\/([^/?#]+)/.exec(url)?.[1] ?? "";
    return hostClass(authority.replace(/^[^@]*@/, "")) === undefined ? url : REDACTED;
  });
  value = value.replaceAll(HOST_PATH, REDACTED);
  for (const pattern of ORCA_IDS) value = value.replaceAll(pattern, REDACTED);
  for (const [pattern] of PRIVATE_ON_PUBLIC) value = value.replaceAll(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`), REDACTED);
  for (const candidate of hostCandidates(value)) {
    if (hostClass(candidate) !== undefined) value = value.replaceAll(candidate.replace(/^\[(.*)\]$/, "$1"), REDACTED);
  }
  for (const pattern of ownerPatterns(owner)) value = value.replaceAll(pattern, "the owner");
  return value;
}

const MAGIC: readonly [RegExp, (data: Buffer) => boolean][] = [
  [/\.png$/, (data) => data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  [/\.jpe?g$/, (data) => data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  [/\.gif$/, (data) => ["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("latin1"))],
  [/\.webp$/, (data) => data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP"],
  [/\.mp4$/, (data) => data.subarray(4, 8).toString("latin1") === "ftyp"],
  [/\.webm$/, (data) => data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))],
];
const EVIDENCE_NAME = /^[A-Za-z\d][\w.-]{0,80}\.(?:png|jpe?g|gif|webp|mp4|webm|txt|log|json)$/;
// A decode and re-encode round trip instead of a regex, which overflows V8's stack on megabytes of input.
function base64(encoded: unknown, limit: number): Buffer | undefined {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > Math.ceil(limit / 3) * 4) return undefined;
  const data = Buffer.from(encoded, "base64");
  return data.toString("base64") === encoded ? data : undefined;
}

// Text is scanned only as the one reading it unambiguously has: UTF-16 needs its byte order mark,
// and anything else must be valid UTF-8 without NULs.
function decodeText(name: string, data: Buffer): string {
  const utf16 = data[0] === 0xff && data[1] === 0xfe ? "le" : data[0] === 0xfe && data[1] === 0xff ? "be" : undefined;
  try {
    if (utf16 !== undefined) {
      if (data.length % 2 !== 0) throw new RangeError("odd length");
      const body = Buffer.from(data.subarray(2));
      if (utf16 === "be") body.swap16();
      return strip(new TextDecoder("utf-16le", { fatal: true }).decode(body));
    }
    if (data.includes(0)) throw new RangeError("NUL");
    return strip(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch {
    throw new Refused(`${name} isn't UTF-8, or UTF-16 with a byte order mark`);
  }
}

// Readable runs inside a binary file, so a secret hidden after an image header is still scanned.
function printable(data: Buffer): string {
  return (data.toString("latin1").match(/[\x20-\x7e]{8,}/g) ?? []).join("\n");
}

export interface EvidenceFile {
  readonly name: string;
  readonly data: Buffer;
  readonly text: string;
}

export function evidenceFile(name: string, encoded: unknown, limit: number): EvidenceFile {
  if (!EVIDENCE_NAME.test(name)) throw new Refused(`${JSON.stringify(name.slice(0, 80))} isn't an evidence file name (png, jpg, gif, webp, mp4, webm, txt, log or json)`);
  const data = base64(encoded, limit);
  if (data === undefined) throw new Refused(`${name} isn't valid base64, or is over ${limit >> 20} MiB`);
  if (data.length > limit) throw new Refused(`${name} must be between 1 byte and ${limit >> 20} MiB`);
  const magic = MAGIC.find(([pattern]) => pattern.test(name));
  if (magic !== undefined && !magic[1](data)) throw new Refused(`${name} isn't the kind of file its name says`);
  return { name, data, text: magic === undefined ? decodeText(name, data) : printable(data) };
}

export function validLabels(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Refused("labels must be a list");
  const labels = value.map((label: unknown) => (typeof label === "string" ? label : ""));
  for (const label of labels) {
    if (label === "agent:go") throw new Refused("agent:go is the owner's authorisation; bots never add it");
    if (!LABEL.test(label)) throw new Refused(`label ${JSON.stringify(label)} isn't in the workflow set (agent:*, review:*, security, bug)`);
  }
  return labels;
}

// Names only the bot and the item: nothing about who asked for the work.
export function footer(name: string, item: string | undefined): string {
  return `\n\n---\n<sub>${name} (Orca agent)${item === undefined ? "" : ` · Orca item ${item}`}</sub>`;
}

function findings(stdout: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) return "unknown rule";
    throw error;
  }
  if (!Array.isArray(parsed)) return "unknown rule";
  return [...new Set(parsed.map((finding: unknown) => (isObject(finding) ? string(finding["RuleID"]) || "?" : "?")))].join(", ");
}

export async function scan(texts: readonly string[], options: { timeout?: number } = {}): Promise<void> {
  const config = process.env["AGENT_GITHUB_BETTERLEAKS_CONFIG"];
  const binary = process.env["AGENT_GITHUB_BETTERLEAKS"] ?? "betterleaks";
  const args = [
    "stdin", "--no-banner", "--no-color", "--redact", "--log-level", "error", "--ignore-gitleaks-allow",
    "--report-format", "json", "--report-path", "-",
    ...(config === undefined || config === "" ? [] : ["--config", config]),
  ];
  const input = texts.flatMap((text) => [text, shadow(text)]).join("\n\n");
  const { code, stdout } = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env["PATH"] ?? "" }, timeout: options.timeout ?? SCAN_TIMEOUT, killSignal: "SIGKILL" });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-64 * 1024); });
    child.once("error", reject);
    child.once("close", (exit) => { resolve({ code: exit, stdout: output }); });
    child.once("exit", (_exit, signal) => {
      if (signal !== null) resolve({ code: null, stdout: "" });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
  if (code === 0) return;
  if (code === 1) throw new Refused(`Betterleaks found possible secrets (${findings(stdout)}); remove them and try again`);
  throw new Refused("the Betterleaks scan failed or timed out, so nothing was sent");
}
