import { appendFileSync, promises as fs, renameSync, statSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { linkedMainCheckout, physical } from "./git.ts";
import { install, Refused, type Entry, type Quota, type SourceLimits, within } from "./install.ts";

const MAX_REQUEST = 64 * 1024;
const IDLE = 30_000;
const MAX_CONNECTIONS = 8;
const MAX_PENDING = 8;
const MAX_LOG = 1 << 20;

export type Log = (record: Record<string, unknown>) => void;

export interface ServeOptions {
  readonly socket: string;
  readonly dir: string;
  readonly sandbox: string;
  readonly worktree: string;
  readonly visible: readonly string[];
  readonly deny: readonly string[];
  readonly shadowDirs: readonly string[];
  readonly flock?: string;
  readonly quota?: Quota;
  readonly log?: Log;
}

export type Reply = { ok: true; entry: Entry } | { ok: false; error: string };

async function physicalAll(paths: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const path of paths) resolved.push((await physical(path)) ?? path);
  return resolved;
}

/**
 * Only the launcher's worktree is trusted. Its main checkout joins it when the two link to each
 * other, the sandbox can see it and it isn't one of the shared top-level directories itself.
 */
export async function sourceLimits(worktree: string, given: readonly string[], denied: readonly string[]): Promise<SourceLimits> {
  const visible = await physicalAll(given);
  const deny = await physicalAll(denied);
  const real = await fs.realpath(worktree);
  const guard = (path: string) => within(path, visible) && !within(path, deny);
  const roots = [real];
  const main = await linkedMainCheckout(real, guard);
  if (main !== undefined && main !== real && guard(main) && !visible.includes(main)) roots.push(main);
  return { roots, owner: main !== undefined && roots.includes(main) ? main : real, visible, deny };
}

/** Appends JSON lines to a file, keeping it and one rotated copy under 1 MiB each. */
export function fileLog(path: string, limit = MAX_LOG): Log {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    size = 0;
  }
  return (record) => {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`;
    if (size + line.length > limit) {
      try {
        renameSync(path, `${path}.1`);
      } catch {
        // Nothing to rotate yet.
      }
      size = 0;
    }
    appendFileSync(path, line, { mode: 0o600 });
    size += Buffer.byteLength(line);
  };
}

function text(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !value.includes("\0") ? value : undefined;
}

async function handle(request: Record<string, unknown>, options: ServeOptions, limits: SourceLimits): Promise<Reply> {
  if (request["op"] !== "install") return { ok: false, error: "unknown op" };
  const path = text(request["path"], 4096);
  if (path === undefined || !isAbsolute(path)) return { ok: false, error: "path must be an absolute path" };
  const name = request["name"] === undefined ? undefined : text(request["name"], 128);
  if (request["name"] !== undefined && name === undefined) return { ok: false, error: "invalid name" };
  const cwd = text(request["cwd"], 4096);
  const entry = await install({
    dir: options.dir,
    source: path,
    ...(name === undefined ? {} : { name }),
    allowShadow: false,
    shadowDirs: options.shadowDirs,
    installer: { kind: "sandbox", sandbox: options.sandbox, owner: limits.owner },
    ...(cwd === undefined ? {} : { cwd }),
    limits,
    ...(options.quota === undefined ? {} : { quota: options.quota }),
    ...(options.flock === undefined ? {} : { flock: options.flock }),
  });
  return { ok: true, entry };
}

async function readRequest(socket: Socket): Promise<Record<string, unknown>> {
  socket.setTimeout(IDLE, () => socket.destroy());
  let data = Buffer.alloc(0);
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    data = Buffer.concat([data, chunk as Buffer]);
    if (data.length > MAX_REQUEST) throw new Refused("request too long");
    if (data.includes(10)) break;
  }
  const newline = data.indexOf(10);
  const line = data.subarray(0, newline === -1 ? data.length : newline).toString("utf8");
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("expected a JSON object");
  return value as Record<string, unknown>;
}

function describe(error: unknown): string {
  if (error instanceof Refused) return error.message;
  if (error instanceof SyntaxError) return "bad request: invalid JSON";
  return "dev-bin could not complete the install";
}

export async function serve(options: ServeOptions): Promise<Server> {
  const log = options.log ?? ((record) => { process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`); });
  const limits = await sourceLimits(options.worktree, options.visible, options.deny);
  await fs.unlink(options.socket).catch(() => undefined);

  // One install at a time per sandbox. A request holds its pending slot until its work settles,
  // even after its client disconnects, so a flood of hang-ups can't grow the queue.
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  const server = createServer((socket) => {
    let closed = false;
    socket.on("error", () => socket.destroy());
    socket.on("close", () => { closed = true; });
    void (async () => {
      let request: Record<string, unknown> = {};
      let reply: Reply;
      try {
        request = await readRequest(socket);
        if (pending >= MAX_PENDING) throw new Refused("too many installs are waiting; try again shortly");
        pending++;
        const work = queue.then(async () => (closed ? undefined : handle(request, options, limits))).finally(() => { pending--; });
        queue = work.catch(() => undefined);
        const result = await work;
        if (result === undefined) return;
        reply = result;
      } catch (error) {
        if (!(error instanceof Refused || error instanceof SyntaxError)) log({ event: "error", error: String(error).slice(0, 300) });
        reply = { ok: false, error: describe(error) };
      }
      log({
        event: reply.ok ? "installed" : "refused",
        sandbox: options.sandbox,
        path: typeof request["path"] === "string" ? request["path"].slice(0, 512) : null,
        ...(reply.ok ? { name: reply.entry.name, sha256: reply.entry.sha256 } : { error: reply.error.slice(0, 300) }),
      });
      socket.end(`${JSON.stringify(reply)}\n`);
    })();
  });
  server.maxConnections = MAX_CONNECTIONS;

  const umask = process.umask(0o177);
  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(options.socket, () => { resolveListen(); });
    });
  } finally {
    process.umask(umask);
  }
  await fs.chmod(options.socket, 0o600);
  log({ event: "start", sandbox: options.sandbox, roots: limits.roots, owner: limits.owner });
  return server;
}
