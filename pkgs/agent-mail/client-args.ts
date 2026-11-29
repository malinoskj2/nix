import { HELP } from "./client-help.ts";
import { repr } from "./protocol.ts";

type Command = Exclude<keyof typeof HELP, "main">;
type Scope = "main" | Command;
type Value = string | boolean | number | string[];
type Option = "flag" | "text" | "append" | "int" | "ttl" | "required" | "requiredAppend";

const OPTIONS: Record<Scope, Record<string, Option>> = {
  main: { "--agent": "text", "--json": "flag" },
  identity: {},
  list: { "--new": "flag", "--limit": "int" },
  read: {},
  send: {
    "--to": "requiredAppend", "--cc": "append", "--subject": "required", "--text": "text",
    "--text-file": "text", "--reply-to": "text", "--grant": "text",
  },
  sent: {},
  grants: { "--all": "flag" },
  grant: { "--agent": "required", "--purpose": "required", "--ttl": "ttl", "--to": "requiredAppend", "--from": "append", "--max-sends": "int" },
  expect: { "--agent": "required", "--purpose": "required", "--ttl": "ttl", "--from": "requiredAppend" },
  revoke: {},
};

const POSITIONAL: Partial<Record<Command, string>> = { identity: "action", read: "id", revoke: "id" };
const TTL = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

export class Usage extends Error {
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

function usageError(scope: Scope, message: string): never {
  const usage = HELP[scope].split("\n\n", 1)[0];
  const program = scope === "main" ? "agent-mail" : `agent-mail ${scope}`;
  throw new Usage(`${usage}\n${program}: error: ${message}\n`, 2);
}

function choices(scope: Scope, name: string, value: string, valid: readonly string[]): never {
  return usageError(scope, `argument ${name}: invalid choice: ${repr(value)} (choose from ${valid.map(repr).join(", ")})`);
}

function isCommand(name: string): name is Command {
  return name !== "main" && Object.hasOwn(OPTIONS, name);
}

function optionLike(token: string): boolean {
  return token.startsWith("-") && token !== "-" && !/^-(?:\d+|\d*\.\d+)$/.test(token);
}

function optionName(scope: Scope, key: string): string {
  if (key === "-h" || key === "--help" || Object.hasOwn(OPTIONS[scope], key)) return key;
  if (!key.startsWith("--")) return key;
  const candidates = ["--help", ...Object.keys(OPTIONS[scope])].filter((option) => option.startsWith(key));
  if (candidates.length > 1) usageError(scope, `ambiguous option: ${key} could match ${candidates.join(", ")}`);
  return candidates[0] ?? key;
}

function optionValue(scope: Scope, key: string, kind: Option, value: string): string | number {
  if (kind === "int") {
    if (!/^[+-]?\d(?:_?\d)*$/.test(value.trim())) usageError(scope, `argument ${key}: invalid int value: ${repr(value)}`);
    return Number(value.replaceAll("_", ""));
  }
  if (kind === "ttl") {
    const match = /^(\d+)([smhd]?)$/.exec(value);
    if (!match) usageError(scope, `argument ${key}: use seconds or a number with s, m, h or d`);
    const factor = Object.entries(TTL).find(([unit]) => unit === match[2])?.[1] ?? 1;
    return Number(match[1]) * factor;
  }
  return value;
}

export interface Args {
  command: Command;
  agent: string | undefined;
  json: boolean;
  position: string | undefined;
  options: Map<string, Value>;
}

function namedOption(scope: Scope, options: Map<string, Value>, token: string, next: string | undefined): number {
  const [key = "", attached] = token.startsWith("--") ? token.split(/=(.*)/s, 2) : [token];
  const name = optionName(scope, key);
  const kind = OPTIONS[scope][name];
  const help = name === "-h" || name === "--help";
  if (help || kind === "flag") {
    if (attached !== undefined) usageError(scope, `argument ${name}: ignored explicit argument ${repr(attached)}`);
    if (help) throw new Usage(HELP[scope], 0);
    options.set(name, true);
    return 1;
  }
  if (kind === undefined) return 0;
  const value = attached ?? next;
  if (value === undefined || (attached === undefined && optionLike(value))) {
    usageError(scope, `argument ${name}: expected one argument`);
  }
  setOption({ scope, options, name, kind, value });
  return attached === undefined ? 2 : 1;
}

function setOption({ scope, options, name, kind, value }: {
  scope: Scope;
  options: Map<string, Value>;
  name: string;
  kind: Option;
  value: string;
}): void {
  if (kind === "append" || kind === "requiredAppend") {
    const previous = options.get(name);
    if (Array.isArray(previous)) previous.push(value);
    else options.set(name, [value]);
    return;
  }
  const conflicting = name === "--text" ? "--text-file" : name === "--text-file" ? "--text" : undefined;
  if (conflicting !== undefined && options.has(conflicting)) {
    usageError(scope, `argument ${name}: not allowed with argument ${conflicting}`);
  }
  options.set(name, optionValue(scope, name, kind, value));
}

function validateRequired(command: Command, options: Map<string, Value>, position: string | undefined): void {
  const missing = Object.entries(OPTIONS[command])
    .filter(([name, kind]) => (kind === "required" || kind === "requiredAppend") && !options.has(name))
    .map(([name]) => name);
  const expected = POSITIONAL[command];
  if (expected !== undefined && position === undefined) missing.push(expected);
  if (missing.length) usageError(command, `the following arguments are required: ${missing.join(", ")}`);
}

interface ParsedWords {
  options: Map<string, Value>;
  words: { text: string; positional: boolean }[];
  rest: readonly string[];
}

function readArgs(scope: Scope, argv: readonly string[]): ParsedWords {
  const options = new Map<string, Value>();
  const words: ParsedWords["words"] = [];
  let literal = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token === "--" && !literal) {
      literal = true;
    } else if (!literal && optionLike(token)) {
      const used = namedOption(scope, options, token, argv[index + 1]);
      if (used === 0) words.push({ text: token, positional: false });
      else index += used - 1;
    } else {
      words.push({ text: token, positional: true });
      if (scope === "main") return { options, words, rest: argv.slice(index + 1) };
    }
  }
  return { options, words, rest: [] };
}

export function parseArgs(argv: readonly string[]): Args {
  const global = readArgs("main", argv);
  const last = global.words.at(-1);
  if (last?.positional !== true) usageError("main", "the following arguments are required: cmd");
  const command = last.text;
  if (!isCommand(command)) choices("main", "cmd", command, Object.keys(OPTIONS).slice(1));
  const { words, options } = readArgs(command, global.rest);
  const index = POSITIONAL[command] === undefined ? -1 : words.findIndex(({ positional }) => positional);
  const position = index < 0 ? undefined : words.splice(index, 1)[0]?.text;
  validateRequired(command, options, position);
  if (command === "identity" && position !== undefined && position !== "status" && position !== "create") {
    choices(command, "action", position, ["status", "create"]);
  }
  const unknown = [...global.words.slice(0, -1), ...words].map(({ text }) => text);
  if (unknown.length) usageError("main", `unrecognized arguments: ${unknown.join(" ")}`);
  const agent = global.options.get("--agent");
  return { command, agent: typeof agent === "string" ? agent : undefined, json: global.options.has("--json"), position, options };
}
