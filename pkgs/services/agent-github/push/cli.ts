interface Command {
  readonly program: string;
  readonly help: string;
  readonly options: readonly string[];
  readonly acceptsBranch?: true;
}

interface Arguments {
  readonly values: ReadonlyMap<string, string>;
  readonly positional: string | undefined;
}

class UsageError extends Error {}

function takesValue(argument: string): boolean {
  return argument === "-" || !argument.startsWith("-") || /^-\d*(?:\.\d+)?$/.test(argument);
}

function findOption(argument: string, options: readonly string[]): { name: string; inline: string | undefined } | undefined {
  const equals = argument.indexOf("=");
  const flag = equals < 0 ? argument : argument.slice(0, equals);
  if (flag === "--") return undefined;
  const inline = equals < 0 ? undefined : argument.slice(equals + 1);
  if (flag.startsWith("-h")) return { name: "--help", inline };

  if (options.includes(flag)) return { name: flag, inline };
  const matches = options.filter((option) => option.startsWith(flag));
  if (matches.length > 1) throw new UsageError(`ambiguous option: ${argument} could match ${matches.join(", ")}`);
  const name = matches[0];
  return name === undefined ? undefined : { name, inline };
}

function optionValue(option: { name: string; inline: string | undefined }, input: Iterator<string, undefined>): string {
  const value = option.inline ?? input.next().value;
  if (value === undefined || (option.inline === undefined && !takesValue(value))) {
    throw new UsageError(`argument ${option.name}: expected one argument`);
  }
  return value;
}

function readOption(command: Command, argument: string, input: Iterator<string, undefined>, values: Map<string, string>): "unknown" | "help" | "handled" {
  const option = findOption(argument, command.options);
  if (option === undefined) return "unknown";
  if (option.name !== "--help") {
    values.set(option.name, optionValue(option, input));
    return "handled";
  }
  if (option.inline !== undefined) {
    throw new UsageError(`argument -h/--help: ignored explicit argument '${option.inline}'`);
  }
  return "help";
}

function takeBranch(command: Command, branch: string | undefined, argument: string, unexpected: string[]): string | undefined {
  if (command.acceptsBranch && branch === undefined) return argument;
  unexpected.push(argument);
  return branch;
}

function parse(command: Command, argv: readonly string[]): Arguments | undefined {
  const values = new Map<string, string>();
  const unexpected: string[] = [];
  const separator = argv.indexOf("--");
  const input = (separator < 0 ? argv : argv.slice(0, separator)).values();
  let positional: string | undefined;

  for (const argument of input) {
    if (takesValue(argument)) {
      positional = takeBranch(command, positional, argument, unexpected);
      continue;
    }
    const outcome = readOption(command, argument, input, values);
    if (outcome === "help") return undefined;
    if (outcome === "unknown") unexpected.push(argument);
  }

  if (separator >= 0) {
    const tail = argv.slice(command.acceptsBranch ? separator + 1 : separator);
    if (command.acceptsBranch) positional ??= tail.shift();
    unexpected.push(...tail);
  }
  if (unexpected.length > 0) throw new UsageError(`unrecognized arguments: ${unexpected.join(" ")}`);
  return { values, positional };
}

export function parseArguments(command: Command, argv: readonly string[]): Arguments | undefined {
  try {
    const args = parse(command, argv);
    if (args === undefined) process.stdout.write(command.help);
    return args;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${command.help.split("\n")[0]}\n${command.program}: error: ${error.message}\n`);
    process.exitCode = 2;
    return undefined;
  }
}
