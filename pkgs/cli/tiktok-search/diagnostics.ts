import { integer, sorts } from "./records.ts";

const program = "tiktok-search";
const prefix = "usage: ";
const description = "Collect TikTok's normal browser search responses; never replay signed requests.";
const options = [
  { usage: "[-h]", label: "-h, --help", help: "show this help message and exit" },
  { usage: "--since SINCE" },
  { usage: "--until UNTIL", help: "inclusive UTC calendar date" },
  { usage: "[--min-views MIN_VIEWS]" },
  { usage: "[--min-likes MIN_LIKES]" },
  { usage: `[--sort {${sorts.join(",")}}]` },
  { usage: "[--max-pages MAX_PAGES]" },
  { usage: "[--max-videos MAX_VIDEOS]" },
  { usage: "[--timeout TIMEOUT]", help: "total collection seconds" },
  { usage: "[--headed]" },
  { usage: "[--no-sandbox]", help: "only for the agent container" },
  { usage: "[--profile PROFILE]" },
  { usage: "--output-dir OUTPUT_DIR" },
];

function terminalWidth(): number {
  const columns = integer(process.env["COLUMNS"] ?? "");
  if (columns !== null && columns > 0n) return Number(columns) - 2;
  return (process.stdout.isTTY && process.stdout.columns > 0 ? process.stdout.columns : 80) - 2;
}

function wrap(parts: readonly string[], width: number, margin = "", firstMargin = margin): string[] {
  const lines: string[] = [];
  let line = firstMargin;
  let empty = true;
  for (const part of parts) {
    if (!empty && line.length + 1 + part.length > width) {
      lines.push(line);
      line = margin;
      empty = true;
    }
    line += empty ? part : ` ${part}`;
    empty = false;
  }
  if (!empty) lines.push(line);
  return lines;
}

function usage(width: number): string {
  const flags = options.map((option) => option.usage);
  const singleLine = `${prefix}${program} ${flags.join(" ")} query`;
  if (singleLine.length <= width) return `${singleLine}\n`;

  // argparse gives positionals their own wrap group when the usage takes multiple lines.
  const heading = `${prefix}${program}`;
  if (heading.length <= 0.75 * width) {
    const indent = " ".repeat(heading.length + 1);
    return `${[...wrap([program, ...flags], width, indent, prefix), `${indent}query`].join("\n")}\n`;
  }
  const indent = " ".repeat(prefix.length);
  const actions = wrap([...flags, "query"], width, indent);
  const lines = actions.length > 1 ? [...wrap(flags, width, indent), `${indent}query`] : actions;
  return `${[heading, ...lines].join("\n")}\n`;
}

function wrapWords(text: string, width: number): string[] {
  const max = Math.max(width, 1);
  const words = text.split(" ").flatMap((word) => {
    const parts = [];
    for (let start = 0; start < word.length; start += max) parts.push(word.slice(start, start + max));
    return parts;
  });
  return wrap(words, max);
}

export function formatHelp(): string {
  const width = terminalWidth();
  const helpColumn = Math.min(24, Math.max(width - 20, 4));
  const indent = " ".repeat(helpColumn);
  const entries = options.flatMap((option) => {
    const label = `  ${option.label ?? option.usage.replaceAll(/^\[|\]$/gu, "")}`;
    if (option.help === undefined) return [label];
    const [first = "", ...rest] = wrapWords(option.help, Math.max(width - helpColumn, 11));
    const heading = label.length <= helpColumn - 2 ? [`${label.padEnd(helpColumn)}${first}`] : [label, `${indent}${first}`];
    return [...heading, ...rest.map((line) => `${indent}${line}`)];
  });
  return [usage(width), ...wrapWords(description, width), "", "positional arguments:", "  query", "", "options:", ...entries, "", "exit codes:", "  0  collected", "  1  collection failed; results.json says why", "  2  wrong arguments", ""].join("\n");
}

export function formatError(message: string): string {
  return `${usage(terminalWidth())}${program}: error: ${message}\n`;
}

const whitespaceEscapes = new Map([["\n", "\\n"], ["\r", "\\r"], ["\t", "\\t"]]);

export function repr(value: string): string {
  const delimiter = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replaceAll(/[\p{C}\p{Z}\\'"]/gu, (char) => {
    if (char === delimiter || char === "\\") return `\\${char}`;
    if (char === " " || char === "'" || char === '"') return char;
    const short = whitespaceEscapes.get(char);
    if (short !== undefined) return short;
    const point = char.codePointAt(0) ?? 0;
    const hex = point.toString(16);
    if (point <= 0xff) return `\\x${hex.padStart(2, "0")}`;
    if (point <= 0xffff) return `\\u${hex.padStart(4, "0")}`;
    return `\\U${hex.padStart(8, "0")}`;
  });
  return `${delimiter}${escaped}${delimiter}`;
}
