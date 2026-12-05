import { promises as fs } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { findGit } from "./git.ts";
import { install, Refused, type Entry, type SourceLimits, within } from "./install.ts";

const MAX_REQUEST = 64 * 1024;
const IDLE = 30_000;

export interface ServeOptions {
  readonly socket: string;
  readonly dir: string;
  readonly sandbox: string;
  readonly worktree: string;
  readonly visible: readonly string[];
  readonly deny: readonly string[];
  readonly shadowDirs: readonly string[];
  readonly flock?: string;
  readonly log?: (record: Record<string, unknown>) => void;
}

export type Reply = { ok: true; entry: Entry } | { ok: false; error: string };

/** The worktree, and the main checkout a linked worktree builds into, when the sandbox can reach it. */
export async function sourceLimits(worktree: string, given: readonly string[], denied: readonly string[]): Promise<SourceLimits> {
  const physical = async (paths: readonly string[]): Promise<string[]> => {
    const resolved: string[] = [];
    for (const path of paths) resolved.push(await fs.realpath(path).catch(() => path));
    return resolved;
  };
  const visible = await physical(given);
  const deny = await physical(denied);
  const real = await fs.realpath(worktree);
  const roots = [real];
  const git = await findGit(real, (path) => within(path, visible));
  if (git !== undefined && git.repo !== real && within(git.repo, visible) && !within(git.repo, deny)) {
    const repo = await fs.realpath(git.repo).catch(() => undefined);
    if (repo !== undefined && within(repo, visible) && !within(repo, deny)) roots.push(repo);
  }
  return { roots, deny, visible };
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
    allowShadow: request["allowShadow"] === true,
    shadowDirs: options.shadowDirs,
    installer: { kind: "sandbox", sandbox: options.sandbox },
    ...(cwd === undefined ? {} : { cwd }),
    limits,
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

  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    void (async () => {
      let request: Record<string, unknown> = {};
      let reply: Reply;
      try {
        request = await readRequest(socket);
        reply = await handle(request, options, limits);
      } catch (error) {
        if (!(error instanceof Refused || error instanceof SyntaxError)) log({ event: "error", error: String(error).slice(0, 300) });
        reply = { ok: false, error: describe(error) };
      }
      log({
        event: reply.ok ? "installed" : "refused",
        sandbox: options.sandbox,
        path: typeof request["path"] === "string" ? request["path"].slice(0, 512) : null,
        ...(reply.ok ? { name: reply.entry.name, sha256: reply.entry.sha256 } : { error: reply.error }),
      });
      socket.end(`${JSON.stringify(reply)}\n`);
    })();
  });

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
  log({ event: "start", sandbox: options.sandbox, roots: limits.roots });
  return server;
}
