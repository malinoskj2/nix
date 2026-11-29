import { parseArgs } from "node:util";
import { trim } from "./text.ts";

export type Member = "codex" | "claude" | "gemini";

const members: readonly Member[] = ["codex", "claude", "gemini"];

const options = {
  help: { type: "boolean", short: "h" },
  "prompt-file": { type: "string" },
  "context-file": { type: "string", multiple: true },
  "out-dir": { type: "string" },
  timeout: { type: "string" },
  members: { type: "string" },
} as const;

const flags = Object.keys(options).map((name) => `--${name}`);

const optionLabels = flags.slice(1).map((flag) => `${flag} ${flag.slice(2).replaceAll("-", "_").toUpperCase()}`);

const usageParts = ["[-h]", ...optionLabels.map((label, index) => index === 0 ? label : `[${label}]`)];

function wrap(parts: readonly string[], width: number, firstColumn = 0, nextColumn = firstColumn): string[] {
  const lines: string[] = [];
  let column = firstColumn;
  let line = "";
  for (const part of parts) {
    if (line !== "" && column + 1 + part.length > width) {
      lines.push(line);
      column = nextColumn;
      line = "";
    }
    const text = line === "" ? part : ` ${part}`;
    line += text;
    column += text.length;
  }
  if (line !== "") lines.push(line);
  return lines;
}

export function formatUsage(columns: number): string {
  const width = columns - 2;
  const prefix = "usage: ";
  const program = "council.py";
  if (prefix.length + program.length <= width * 0.75) {
    const nextColumn = prefix.length + program.length + 1;
    const [first, ...rest] = wrap([program, ...usageParts], width, prefix.length, nextColumn);
    return [prefix + first, ...rest.map((line) => " ".repeat(nextColumn) + line)].join("\n");
  }
  const lines = wrap(usageParts, width, prefix.length).map((line) => " ".repeat(prefix.length) + line);
  return [prefix + program, ...lines].join("\n");
}

export function formatHelp(columns: number): string {
  const width = columns - 2;
  const description = wrap("Ask Codex, Claude and Gemini the same question in parallel.".split(" "), Math.max(width, 11)).join("\n");
  const position = Math.min(24, Math.max(width - 20, 4));
  const label = "  -h, --help";
  const [first, ...rest] = wrap("show this help message and exit".split(" "), Math.max(width, position + 11), position);
  const helpLines = label.length <= position - 2
    ? [label.padEnd(position) + first, ...rest.map((line) => " ".repeat(position) + line)]
    : [label, ...[first, ...rest].map((line) => " ".repeat(position) + line)];
  return [formatUsage(columns), "", description, "", "options:", ...helpLines, ...optionLabels.map((option) => `  ${option}`), ""].join("\n");
}

export class UsageError extends Error {}

interface CouncilArguments {
  readonly promptFile: string;
  readonly contextFiles: readonly string[];
  readonly outDir: string | undefined;
  readonly timeout: bigint;
  readonly members: readonly Member[];
}

function isMember(value: string): value is Member {
  return members.some((member) => member === value);
}

export function decimalInteger(value: string): string | undefined {
  const integer = value.replaceAll(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if (!/^[+-]?\p{Decimal_Number}(?:_?\p{Decimal_Number})*$/u.test(integer)) return undefined;
  const digits = integer.replaceAll("_", "").replaceAll(/\p{Decimal_Number}/gu, asciiDigit);
  return digits.length - Number(digits.startsWith("+") || digits.startsWith("-")) > 4300 ? undefined : digits;
}

function parseTimeout(value: string): bigint {
  const digits = decimalInteger(value);
  if (digits === undefined) throw new UsageError(`argument --timeout: invalid int value: ${quoteArgument(value)}`);
  return BigInt(digits);
}

function asciiDigit(digit: string): string {
  let code = digit.codePointAt(0) ?? 0;
  let offset = 0;
  // Adjacent Unicode decimal digit blocks run in groups of ten.
  while (/\p{Decimal_Number}/u.test(String.fromCodePoint(--code))) offset++;
  return String(offset % 10);
}

function quoteArgument(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = Array.from(value, (character) => {
    if (character === "\n") return "\\n";
    if (character === "\r") return "\\r";
    if (character === "\t") return "\\t";
    if (character === quote || character === "\\") return `\\${character}`;
    if (character === " " || !/[\p{C}\p{Z}]/u.test(character)) return character;
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
    if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
    return `\\U${code.toString(16).padStart(8, "0")}`;
  });
  return quote + escaped.join("") + quote;
}

function matchingFlags(token: string): readonly string[] {
  if (token.startsWith("-h")) return ["-h"];
  if (token === "--") return [];

  const name = token.split("=", 1)[0] ?? token;
  if (flags.includes(name)) return [name];
  if (name === "-" && token.startsWith("-=")) return ["-h", ...flags];
  return token.startsWith("--") ? flags.filter((flag) => flag.startsWith(name)) : [];
}

function matchFlag(token: string): string | undefined {
  const matches = matchingFlags(token);
  if (matches.length > 1) {
    throw new UsageError(`ambiguous option: ${token} could match ${matches.join(", ")}`);
  }
  return matches[0];
}

function isOption(token: string): boolean {
  return matchingFlags(token).length > 0 || (token.length > 1 && token.startsWith("-")
    && !token.includes(" ") && !/^-(?:\p{Decimal_Number}+|\p{Decimal_Number}*\.\p{Decimal_Number}+)$/u.test(token));
}

function normalizeHelp(token: string, inline: string | undefined): string[] {
  if (inline !== undefined && !/^-h[^=]/u.test(token)) {
    throw new UsageError(`argument -h/--help: ignored explicit argument ${quoteArgument(inline)}`);
  }
  return ["--help"];
}

function optionValue(flag: string, inline: string | undefined, next: string | undefined): string {
  if (inline !== undefined) return inline;
  if (next === undefined || isOption(next)) throw new UsageError(`argument ${flag}: expected one argument`);
  return next;
}

// Normalize argparse's long-option abbreviations, value handling and error order.
function normalize(args: readonly string[]): { normalized: string[]; unknown: string[] } {
  const normalized: string[] = [];
  const unknown: string[] = [];
  let index = 0;
  while (index < args.length) {
    const token = args[index++] ?? "";
    if (token === "--") {
      unknown.push(...args.slice(index - 1));
      break;
    }

    const flag = matchFlag(token);
    if (flag === undefined) {
      unknown.push(token);
      continue;
    }

    const equals = token.indexOf("=");
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    if (flag === "-h" || flag === "--help") return { normalized: normalizeHelp(token, inline), unknown };

    const value = optionValue(flag, inline, args.at(index));
    if (inline === undefined) index++;
    if (flag === "--timeout") parseTimeout(value);
    normalized.push(`${flag}=${value}`);
  }
  return { normalized, unknown };
}

export function parseArguments(args: readonly string[]): CouncilArguments | "help" {
  const { normalized, unknown } = normalize(args);
  const { values } = parseArgs({ args: normalized, options });
  if (values.help) return "help";
  if (values["prompt-file"] === undefined) {
    throw new UsageError("the following arguments are required: --prompt-file");
  }
  if (unknown.length > 0) throw new UsageError(`unrecognized arguments: ${unknown.join(" ")}`);

  const requested = (values.members ?? members.join(",")).split(",").map(trim).filter(Boolean);
  if (requested.length === 0 || !requested.every(isMember)) {
    throw new UsageError(`members must be drawn from ${members.join(", ")}`);
  }
  const timeout = values.timeout === undefined ? 900n : parseTimeout(values.timeout);
  if (timeout <= 0n) throw new UsageError("--timeout must be positive");
  return {
    promptFile: values["prompt-file"],
    contextFiles: values["context-file"] ?? [],
    outDir: values["out-dir"],
    timeout,
    members: requested,
  };
}
