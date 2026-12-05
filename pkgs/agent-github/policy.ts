import { spawn } from "node:child_process";
import { role } from "./apps.ts";
import type { Op } from "./apps.ts";
import { isObject, Refused, string } from "./protocol.ts";

export const MAX_TEXT = 64 * 1024;
export const MAX_TITLE = 256;
const LABEL = /^(?:agent:[\da-z-]{1,40}|review:[\da-z-]{1,40}|security|bug)$/;
const SCAN_TIMEOUT = 30_000;
const PRIVATE_ON_PUBLIC: readonly [RegExp, string][] = [
  [/\/home\/jesse\b/, "a host home path"],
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
  [/\bhttps?:\/\/(?:0x[\da-f]{1,8}|\d{8,10})(?![\w.])/i, "a numeric host address"],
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

export function publicSafe(texts: readonly string[]): void {
  for (const text of texts) {
    const seen = [text, shadow(text)];
    for (const [pattern, what] of PRIVATE_ON_PUBLIC) {
      if (seen.some((value) => pattern.test(value))) throw new Refused(`the text contains ${what}, which never goes to a public repository`);
    }
  }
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
const BASE64 = /^(?:[\da-z+/]{4})*(?:[\da-z+/]{2}==|[\da-z+/]{3}=)?$/i;

function decodeText(data: Buffer): string {
  const utf16 = data.length >= 2 && ((data[0] === 0xff && data[1] === 0xfe) || data.subarray(0, 64).filter((byte) => byte === 0).length > 8);
  return strip(utf16 ? data.toString("utf16le") : data.toString("utf8"));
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
  if (typeof encoded !== "string" || !BASE64.test(encoded)) throw new Refused(`${name} isn't valid base64`);
  const data = Buffer.from(encoded, "base64");
  if (data.length === 0 || data.length > limit) throw new Refused(`${name} must be between 1 byte and ${limit >> 20} MiB`);
  const magic = MAGIC.find(([pattern]) => pattern.test(name));
  if (magic !== undefined && !magic[1](data)) throw new Refused(`${name} isn't the kind of file its name says`);
  return { name, data, text: magic === undefined ? decodeText(data) : printable(data) };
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
