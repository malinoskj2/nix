import { promises as fs } from "node:fs";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkDirPath, defaultShadowDirs, devName, existingName, install, list, Refused, remove, type Entry } from "./install.ts";
import { fileLog, serve, type Reply } from "./server.ts";

const HELP = `usage:
  dev-bin install <built-binary> [--name N] [--allow-shadow]
  dev-bin list [--json]
  dev-bin remove <name>
  dev-bin dir

Installs a binary you built into $DEV_BIN as dev-<name>, replacing any older copy and
recording where it came from. Inside a sandbox the host performs the install.
list checks each file's size against its record, not its contents.
`;

const SANDBOX_SOCKET = "/run/dev-bin/dev-bin.sock";

function devBinDir(): string {
  return checkDirPath(process.env["DEV_BIN"] || join(homedir(), ".local/dev-bin"));
}

function inSandbox(): boolean {
  return Boolean(process.env["AGENT_SANDBOX_INSTANCE"]);
}

function flock(): string {
  return process.env["DEV_BIN_FLOCK"] || "flock";
}

function describe(entry: Entry): string {
  const git = entry.git;
  const origin = git === undefined
    ? entry.source
    : `${entry.source} (${git.worktree}${git.commit === undefined ? "" : ` @ ${git.commit.slice(0, 12)}`})`;
  return `installed ${entry.name} from ${origin}\nrun it as ${entry.name}`;
}

function parseReply(data: string): Reply {
  const value: unknown = JSON.parse(data);
  if (typeof value !== "object" || value === null) throw new TypeError("not an object");
  if ("ok" in value && value.ok === true && "entry" in value && typeof value.entry === "object" && value.entry !== null) {
    const entry = value.entry as Partial<Entry>;
    if (typeof entry.name === "string" && typeof entry.source === "string") return { ok: true, entry: value.entry as Entry };
  }
  if ("ok" in value && value.ok === false && "error" in value && typeof value.error === "string") return { ok: false, error: value.error };
  throw new TypeError("unexpected reply");
}

async function ask(request: Record<string, unknown>): Promise<Reply> {
  const socket = process.env["DEV_BIN_SOCKET"] || SANDBOX_SOCKET;
  return new Promise((resolveReply, reject) => {
    const client = connect(socket);
    let data = "";
    client.setEncoding("utf8");
    client.setTimeout(300_000, () => { client.destroy(new Error("the host did not answer")); });
    client.on("connect", () => { client.write(`${JSON.stringify(request)}\n`); });
    client.on("data", (chunk: string) => { data += chunk; });
    client.on("error", reject);
    client.on("end", () => {
      try {
        resolveReply(parseReply(data));
      } catch {
        reject(new Error("the host sent an unreadable reply"));
      }
    });
  });
}

async function installThroughHost(source: string, name: string | undefined, allowShadow: boolean): Promise<number> {
  const socket = process.env["DEV_BIN_SOCKET"] || SANDBOX_SOCKET;
  const flags = `${name === undefined ? "" : ` --name ${name}`}${allowShadow ? " --allow-shadow" : ""}`;
  if (allowShadow) {
    process.stderr.write(`dev-bin: --allow-shadow is host-only; ask Tohru to run: dev-bin install ${source}${flags}\n`);
    return 1;
  }
  if (!(await fs.access(socket).then(() => true, () => false))) {
    process.stderr.write(`dev-bin: this sandbox has no dev-bin broker; ask Tohru to run: dev-bin install ${source}${flags}\n`);
    return 1;
  }
  const reply = await ask({ op: "install", path: source, ...(name === undefined ? {} : { name }), cwd: process.cwd() });
  if (!reply.ok) throw new Refused(reply.error);
  process.stdout.write(`${describe(reply.entry)}\n`);
  return 0;
}

async function installCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: "string" }, "allow-shadow": { type: "boolean" } },
  });
  if (positionals.length !== 1) throw new Refused("usage: dev-bin install <built-binary> [--name N] [--allow-shadow]");
  const source = resolve(positionals[0] as string);
  const name = values.name;
  if (name !== undefined) devName(name);

  if (inSandbox()) return installThroughHost(source, name, values["allow-shadow"] === true);

  const user = userInfo().username;
  const entry = await install({
    dir: devBinDir(),
    source,
    ...(name === undefined ? {} : { name }),
    allowShadow: values["allow-shadow"] === true,
    shadowDirs: defaultShadowDirs(homedir(), user, process.env["PATH"], process.env["DEV_BIN_SHADOW_PATH"]),
    installer: { kind: "host", user },
    cwd: process.cwd(),
    flock: flock(),
  });
  process.stdout.write(`${describe(entry)}\n`);
  return 0;
}

async function listCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const listing = await list(devBinDir());
  if (values.json) {
    process.stdout.write(`${JSON.stringify(listing, null, 2)}\n`);
    return 0;
  }
  const rows = listing.entries.map((entry) => [
    entry.name,
    entry.installedAt.replace(/\.\d+Z$/, "Z"),
    entry.installedBy.kind === "sandbox" ? `sandbox ${entry.installedBy.sandbox ?? "?"}` : `host ${entry.installedBy.user ?? ""}`.trim(),
    entry.git?.commit?.slice(0, 12) ?? "-",
    entry.state === "ok" ? entry.source : `${entry.source} [${entry.state === "missing" ? "missing" : "size differs from the record"}]`,
  ]);
  if (rows.length > 0) {
    const header = ["NAME", "INSTALLED", "BY", "COMMIT", "SOURCE"];
    const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => (row[index] ?? "").length)));
    for (const row of [header, ...rows]) {
      process.stdout.write(`${row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)).join("  ")}\n`);
    }
  } else {
    process.stdout.write(`nothing installed in ${devBinDir()}\n`);
  }
  for (const file of listing.unmanaged) process.stdout.write(`unmanaged: ${file}\n`);
  return 0;
}

async function removeCommand(args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  if (positionals.length !== 1) throw new Refused("usage: dev-bin remove <name>");
  const name = existingName(positionals[0] as string);
  if (inSandbox()) throw new Refused(`removal runs on the host; ask Tohru to run: dev-bin remove ${name}`);
  const removed = await remove(devBinDir(), name, flock());
  process.stdout.write(removed ? `removed ${name}\n` : `${name} was not installed\n`);
  return 0;
}

async function serveCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      socket: { type: "string" },
      dir: { type: "string" },
      sandbox: { type: "string" },
      worktree: { type: "string" },
      visible: { type: "string", multiple: true },
      deny: { type: "string", multiple: true },
      "shadow-path": { type: "string", multiple: true },
      log: { type: "string" },
    },
  });
  const { socket, sandbox, worktree } = values;
  if (socket === undefined || sandbox === undefined || worktree === undefined) {
    throw new Refused("usage: dev-bin serve --socket S --sandbox NAME --worktree DIR [--dir D] [--visible D]... [--deny D]... [--shadow-path P]... [--log FILE]");
  }
  const user = userInfo().username;
  const extra = (values["shadow-path"] ?? []).join(":");
  await serve({
    socket,
    dir: values.dir === undefined ? devBinDir() : checkDirPath(values.dir),
    sandbox,
    worktree,
    visible: values.visible ?? [worktree],
    deny: values.deny ?? [],
    shadowDirs: defaultShadowDirs(homedir(), user, `${process.env["PATH"] ?? ""}:${extra}`, process.env["DEV_BIN_SHADOW_PATH"]),
    flock: flock(),
    ...(values.log === undefined ? {} : { log: fileLog(values.log) }),
  });
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "install": return installCommand(rest);
    case "list": return listCommand(rest);
    case "remove": return removeCommand(rest);
    case "dir":
      process.stdout.write(`${devBinDir()}\n`);
      return 0;
    case "serve": return serveCommand(rest);
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(HELP);
      return 0;
    default:
      process.stderr.write(HELP);
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`dev-bin: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
