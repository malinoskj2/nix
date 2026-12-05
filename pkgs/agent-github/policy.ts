import { spawn } from "node:child_process";
import { role } from "./apps.ts";
import type { Op } from "./apps.ts";
import { Refused } from "./protocol.ts";

export const MAX_TEXT = 64 * 1024;
export const MAX_TITLE = 256;
const LABEL = /^(agent:[a-z0-9-]{1,40}|review:[a-z0-9-]{1,40}|security|bug)$/;
const PRIVATE_ON_PUBLIC: readonly [RegExp, string][] = [
  [/\/home\/jesse\b/, "a host home path"],
  [/\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "a private address"],
  [/\b192\.168\.\d{1,3}\.\d{1,3}\b/, "a LAN address"],
  [/\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/, "a private address"],
  [/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, "a tailnet address"],
  [/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.j34\b/i, "a home LAN hostname"],
  [/\blocalhost:\d+/i, "a local preview URL"],
];

export function allowed(bot: string, op: Op): void {
  if (!(role(bot)?.ops.includes(op) ?? false)) throw new Refused(`${bot} may not ${op}; see docs/agent-github.md for each bot's operations`);
}

// Keeps newlines and tabs; drops other control characters, including bidi overrides.
export function clean(text: string, limit: number, label: string): string {
  const stripped = text.replaceAll(/\r\n?/g, "\n").replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "");
  if (Buffer.byteLength(stripped) > limit) throw new Refused(`${label} is over ${limit} bytes`);
  return stripped;
}

export function title(text: unknown): string {
  if (typeof text !== "string" || text.trim() === "") throw new Refused("title is missing");
  const value = clean(text, MAX_TITLE, "title").replaceAll("\n", " ").trim();
  return value;
}

export function body(text: unknown, label = "body"): string {
  if (typeof text !== "string" || text.trim() === "") throw new Refused(`${label} is missing`);
  return clean(text, MAX_TEXT, label);
}

export function publicSafe(texts: readonly string[]): void {
  for (const text of texts) {
    for (const [pattern, what] of PRIVATE_ON_PUBLIC) {
      if (pattern.test(text)) throw new Refused(`the text contains ${what}, which never goes to a public repository`);
    }
  }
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

export async function scan(texts: readonly string[]): Promise<void> {
  const config = process.env["AGENT_GITHUB_BETTERLEAKS_CONFIG"];
  const binary = process.env["AGENT_GITHUB_BETTERLEAKS"] ?? "betterleaks";
  const args = [
    "stdin", "--no-banner", "--no-color", "--redact", "--log-level", "error", "--ignore-gitleaks-allow",
    "--report-format", "json", "--report-path", "-",
    ...(config ? ["--config", config] : []),
  ];
  const { code, stdout } = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env["PATH"] ?? "" } });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-64 * 1024); });
    child.once("error", reject);
    child.once("close", (exit) => { resolve({ code: exit, stdout: output }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(texts.join("\n\n"));
  });
  if (code === 0) return;
  if (code === 1) {
    let rules = "";
    try {
      const findings: unknown = JSON.parse(stdout);
      if (Array.isArray(findings)) {
        rules = [...new Set(findings.map((finding: unknown) =>
          typeof finding === "object" && finding !== null && "RuleID" in finding ? String(finding.RuleID) : "?"))].join(", ");
      }
    } catch {
      rules = "unknown";
    }
    throw new Refused(`Betterleaks found possible secrets (${rules}); remove them and try again`);
  }
  throw new Refused("the Betterleaks scan failed, so nothing was sent");
}
