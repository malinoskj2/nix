import { chmod, mkdir, mkdtemp, open, readFile, rm, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { parseArguments } from "./cli.ts";
import { MAX_BUNDLE, MAX_HEADER, jsonObject, Refused, SocketReader, TimedOut } from "./protocol.ts";
import { lfsManifest, receiveObjects } from "./lfs.ts";
import { Push } from "./push.ts";
import { peerPid } from "./unix-socket.ts";

const HELP = `usage: push.py [-h] [--socket SOCKET] [--config CONFIG]

Push sandbox branches to GitHub with a GitHub App token

options:
  -h, --help       show this help message and exit
  --socket SOCKET
  --config CONFIG
`;
const MAX_REQUESTS = 4;

function log(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ts: Date.now() / 1000, ...record })}\n`);
}

function audit(value: unknown, limit: number): string {
  const label = value == null ? "None" : typeof value === "string" ? value : inspect(value, { depth: 0 });
  return label.slice(0, limit);
}

function describeError(error: unknown): string {
  if (error instanceof Refused) return error.message;
  if (error instanceof TimedOut) return "timed out";
  if (error instanceof SyntaxError || error instanceof TypeError) return "bad request: invalid JSON or field type";
  return "the push gateway could not complete the request";
}

async function dispatch(configPath: string, request: Record<string, unknown>, reader: SocketReader) {
  const push = new Push(jsonObject(await readFile(configPath, "utf8")), log);
  const operation = request["op"];

  if (operation === "prepare") return push.prepare(request);
  if (operation !== "push") {
    const name = operation == null ? "None" : inspect(operation, { depth: 0 });
    throw new Refused(`unknown op ${name}`);
  }

  const size = request["size"];
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_BUNDLE) {
    throw new Refused(`the bundle must be between 1 byte and ${MAX_BUNDLE >> 20} MiB`);
  }
  const objects = lfsManifest(request["lfs"]);
  const target = await push.admit(request);
  const directory = await mkdtemp(join(tmpdir(), "agent-push-"));
  try {
    const bundle = join(directory, "push.bundle");
    const file = await open(bundle, "wx", 0o600);
    try {
      await reader.bundle(size, file);
    } finally {
      await file.close();
    }
    const lfs = join(directory, "lfs");
    await mkdir(lfs, { mode: 0o700 });
    await receiveObjects(reader, objects, lfs);
    return await push.push(target, bundle, { directory: lfs, objects });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function reply(socket: Socket, value: object): void {
  socket.end(`${JSON.stringify(value)}\n`, () => { socket.destroy(); });
}

async function serve(socket: Socket, configPath: string): Promise<void> {
  const pid = peerPid(socket);
  let request: Record<string, unknown> = {};
  let response: Awaited<ReturnType<typeof dispatch>> | { ok: false; error: string };
  try {
    const reader = new SocketReader(socket, { idleTimeout: 60_000 });
    request = jsonObject(await reader.header(MAX_HEADER) || "{}", { integerBundleSize: true });
    response = await dispatch(configPath, request, reader);
  } catch (error) {
    response = { ok: false, error: describeError(error) };
  }

  log({
    event: response.ok ? "served" : "refused",
    op: audit(request["op"], 16),
    repo: audit(request["repo"], 200),
    pid,
    ...(response.ok ? {} : { error: response.error.slice(0, 300) }),
  });
  reply(socket, response);
}

async function main(): Promise<void> {
  const args = parseArguments({ program: "push.py", help: HELP, options: ["--help", "--socket", "--config"] }, process.argv.slice(2));
  if (args === undefined) return;

  const path = args.values.get("--socket") ?? join(process.env["AGENT_BROKER_SOCKET_DIR"] ?? ".", "push.sock");
  const configPath = args.values.get("--config") ?? "/etc/agent-broker/push.json";
  if (!path || path.includes("\0") || Buffer.byteLength(path) > 107) throw new Error("invalid Unix socket path");
  try {
    await unlink(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  let active = 0;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => { socket.destroy(); });
    if (active >= MAX_REQUESTS) {
      reply(socket, { ok: false, error: "the push gateway is busy; try again shortly" });
      return;
    }
    active++;
    void serve(socket, configPath)
      .catch(() => { socket.destroy(); })
      .finally(() => { active--; });
  });
  server.on("error", (error) => {
    process.stderr.write(`agent-push: ${error.message}\n`);
    process.exitCode = 1;
  });

  // The socket never has broader permissions while waiting for chmod after bind.
  const umask = process.umask(0o117);
  server.listen(path, () => {
    void chmod(path, 0o660).then(() => log({ event: "start" })).catch((error: unknown) => {
      server.close();
      process.stderr.write(`agent-push: ${describeError(error)}\n`);
      process.exitCode = 1;
    });
  });
  process.umask(umask);
}

await main();
