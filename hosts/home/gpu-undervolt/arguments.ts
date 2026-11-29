import { RUN_DIR } from "./runtime.ts";

const commands = {
  show: "print power limit, offsets, lock, core voltage and the V/F curve",
  factory: "print the factory curve as gpu-undervolt.nix stores it",
  lock: "lock the core clock; lactd runs this before it starts",
  verify: "check lactd applied the undervolt, else reset to stock and fail",
  suspend: "stop lactd and reset to stock before sleep; the resume check starts it again",
  reset: "stop lactd and hold the GPU at stock until the next boot, switch or reapply",
  reapply: "undo a manual reset: restart lactd and the check",
};

type Command = keyof typeof commands;
type Option = "--systemctl" | "--run-dir" | "--expected";
const options: readonly Option[] = ["--systemctl", "--run-dir", "--expected"];

type ArgumentResult =
  | { kind: "command"; command: Command; expected: string; systemctl: string; runDir: string }
  | { kind: "help"; text: string }
  | { kind: "invalid"; text: string };

function isCommand(value: string): value is Command {
  return Object.hasOwn(commands, value);
}

function wrapHelp(text: string, indent: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line.length + word.length + indent.length + 1 > 78) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  return [...lines, line].join(`\n${indent}`);
}

function help(usage: string): string {
  const indent = " ".repeat(24);
  const descriptions = Object.entries(commands)
    .map(([command, description]) => `${`    ${command}`.padEnd(indent.length)}${wrapHelp(description, indent)}`);
  return [
    usage, "", "Read, check or reset the RTX 5090 undervolt.", "",
    "positional arguments:", `  {${Object.keys(commands).join(",")}}`, ...descriptions, "",
    "options:", "  -h, --help            show this help message and exit",
    "  --systemctl SYSTEMCTL", "  --run-dir RUN_DIR", "  --expected EXPECTED",
  ].join("\n");
}

function looksLikeOption(arg: string): boolean {
  return arg.startsWith("-") && arg !== "-" && !/^-(?:\d+|\d*\.\d+)$/u.test(arg);
}

function isHelp(flag: string): boolean {
  return flag.startsWith("-h") || (flag.startsWith("--") && flag.length > 2 && "--help".startsWith(flag));
}

type ParsedOption =
  | { kind: "value"; option: Option; value: string }
  | { kind: "invalid"; message: string }
  | { kind: "help" }
  | { kind: "extra" };

function parseOption(arg: string, next: () => string | undefined): ParsedOption {
  const equals = arg.indexOf("=");
  const flag = equals < 0 ? arg : arg.slice(0, equals);
  const inline = equals < 0 ? undefined : arg.slice(equals + 1);
  if (isHelp(flag)) {
    return inline === undefined ? { kind: "help" }
      : { kind: "invalid", message: `argument -h/--help: ignored explicit argument '${inline}'` };
  }
  const option = flag.length > 2 ? options.find((candidate) => candidate.startsWith(flag)) : undefined;
  if (option === undefined) return { kind: "extra" };
  const value = inline ?? next();
  if (value === undefined || (inline === undefined && looksLikeOption(value))) {
    return { kind: "invalid", message: `argument ${option}: expected one argument` };
  }
  return { kind: "value", option, value };
}

interface ParsedHead {
  readonly kind: "head";
  readonly command: string | undefined;
  readonly settings: ReadonlyMap<Option, string>;
  readonly extra: readonly string[];
  readonly tail: readonly string[];
}

function parseHead(argv: readonly string[]): ParsedHead | Extract<ParsedOption, { kind: "help" | "invalid" }> {
  const settings = new Map<Option, string>();
  const extra: string[] = [];
  const args = argv.values();
  for (const arg of args) {
    if (arg === "--") return { kind: "head", command: args.next().value, settings, extra, tail: [...args] };
    if (!looksLikeOption(arg)) return { kind: "head", command: arg, settings, extra, tail: [...args] };
    const parsed = parseOption(arg, () => args.next().value);
    switch (parsed.kind) {
      case "help":
      case "invalid":
        return parsed;
      case "value":
        settings.set(parsed.option, parsed.value);
        break;
      case "extra":
        extra.push(arg);
        break;
    }
  }
  return { kind: "head", command: undefined, settings, extra, tail: [] };
}

function subcommandHelp(name: string, command: Command, tail: readonly string[]): ArgumentResult | undefined {
  const program = `${name} ${command}`;
  const usage = `usage: ${program} [-h]`;
  for (const arg of tail) {
    if (arg === "--") break;
    const [flag, ...inline] = arg.split("=");
    if (flag === undefined || !isHelp(flag)) continue;
    if (inline.length > 0) {
      return {
        kind: "invalid",
        text: `${usage}\n${program}: error: argument -h/--help: ignored explicit argument '${inline.join("=")}'`,
      };
    }
    return { kind: "help", text: `${usage}\n\noptions:\n  -h, --help  show this help message and exit` };
  }
  return undefined;
}

export function argumentsFor(argv: readonly string[], packagedExpected: string | undefined): ArgumentResult {
  const name = "gpu-undervolt";
  const commandNames = Object.keys(commands);
  const indent = " ".repeat(name.length + 8);
  const expectedUsage = packagedExpected === undefined ? "--expected EXPECTED" : "[--expected EXPECTED]";
  const usage = `usage: ${name} [-h] [--systemctl SYSTEMCTL] [--run-dir RUN_DIR]\n${indent}${expectedUsage}\n${indent}{${commandNames.join(",")}} ...`;
  const invalid = (message: string): ArgumentResult => ({
    kind: "invalid", text: `${usage}\n${name}: error: ${message}`,
  });
  const parsed = parseHead(argv);
  if (parsed.kind === "help") return { kind: "help", text: help(usage) };
  if (parsed.kind === "invalid") return invalid(parsed.message);
  const { command, settings, extra, tail } = parsed;
  if (command !== undefined) {
    if (!isCommand(command)) {
      return invalid(`argument command: invalid choice: '${command}' (choose from '${commandNames.join("', '")}')`);
    }
    const helpResult = subcommandHelp(name, command, tail);
    if (helpResult !== undefined) return helpResult;
  }
  const expected = settings.get("--expected") ?? packagedExpected;
  if (expected === undefined && command === undefined) return invalid("the following arguments are required: --expected, command");
  if (expected === undefined) return invalid("the following arguments are required: --expected");
  if (command === undefined) return invalid("the following arguments are required: command");
  if (extra.length + tail.length > 0) return invalid(`unrecognized arguments: ${[...extra, ...tail].join(" ")}`);
  return {
    kind: "command", command, expected,
    systemctl: settings.get("--systemctl") ?? "systemctl",
    runDir: settings.get("--run-dir") ?? RUN_DIR,
  };
}
