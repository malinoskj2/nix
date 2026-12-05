import { chmodSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import { role } from "./apps.ts";
import { clip, isObject, MAX_LINE, Refused, string } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";

const MAX_REQUESTS = 4;
const MAX_CONNECTIONS = 16;
const READ_DEADLINE = 30_000;
const IDLE_TIMEOUT = 60_000;
const MAX_SMALL_REQUEST = 256 * 1024;
const LARGE_OPS = new Set(["evidence"]);

// Requests are buffered whole. Each bot holds its own share of the broker's memory for them, so
// one bot's requests can't starve another's: one maximum-size request for a bot that may send
// evidence, a few small ones for the rest.
const LARGE_SHARE = MAX_LINE;
const SMALL_SHARE = MAX_SMALL_REQUEST * MAX_REQUESTS;

class Share {
  readonly limit: number;
  held = 0;

  constructor(limit: number) {
    this.limit = limit;
  }
}

function shareFor(bot: string): Share {
  return new Share((role(bot)?.ops ?? []).some((op) => LARGE_OPS.has(op)) ? LARGE_SHARE : SMALL_SHARE);
}

interface Received {
  readonly request: JsonObject;
  readonly size: number;
}

async function readRequest(socket: Socket, deadline: number, share: Share): Promise<Received> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let held = 0;
    const expires = performance.now() + deadline;
    const timer = setTimeout(() => finish(new Refused("request not received in time")), deadline);

    function finish(error?: Error): void {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.pause();
      share.held -= held;
      held = 0;
      if (error) {
        reject(error);
        return;
      }
      try {
        const bytes = Buffer.concat(chunks);
        const newline = bytes.indexOf(10);
        const line = newline < 0 ? bytes : bytes.subarray(0, newline);
        const request: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line) || "{}");
        if (!isObject(request)) throw new Refused("bad request: expected a JSON object");
        resolve({ request, size });
      } catch (cause) {
        reject(cause instanceof Refused ? cause : new Refused("bad request: invalid JSON"));
      }
    }

    function onData(chunk: Buffer): void {
      if (performance.now() >= expires) {
        finish(new Refused("request not received in time"));
        return;
      }
      size += chunk.length;
      if (size > Math.min(MAX_LINE, share.limit)) {
        finish(new Refused("request too long"));
        return;
      }
      if (share.held + chunk.length > share.limit) {
        finish(new Refused("the GitHub broker is busy; try again shortly"));
        return;
      }
      share.held += chunk.length;
      held += chunk.length;
      chunks.push(chunk);
      if (chunk.includes(10)) finish();
    }

    function onEnd(): void {
      finish();
    }

    function onClose(): void {
      finish(new Refused("connection closed before request"));
    }

    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onClose);
  });
}

type Operation = (request: JsonObject) => JsonObject | Promise<JsonObject>;

export function createListener(agent: string, operation: Operation, log: Log, deadline: number): Server {
  const share = shareFor(agent);
  let active = 0;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const destroy = () => {
      socket.destroy();
    };
    socket.on("error", destroy);
    const respond = (reply: JsonObject): void => {
      socket.setTimeout(IDLE_TIMEOUT, destroy);
      socket.end(`${JSON.stringify(reply)}\n`, destroy);
    };
    if (active >= MAX_REQUESTS) {
      respond({ ok: false, error: "the GitHub broker is busy; try again shortly" });
      return;
    }

    active++;
    let request: JsonObject = {};
    void readRequest(socket, deadline, share).then(async (received) => {
      request = received.request;
      if (received.size > MAX_SMALL_REQUEST && !LARGE_OPS.has(string(request["op"]))) throw new Refused("request too long");
      return operation(received.request);
    }).then(respond, (error: unknown) => {
      let reason = "internal error";
      if (error instanceof Refused) reason = error.message;
      else if (error instanceof TypeError) reason = `bad request: ${error.message}`;
      else if (error instanceof Error) reason += `: ${error.name}`;
      log({ event: "refused", agent, op: clip(request["op"], 20), error: clip(reason, 300) });
      respond({ ok: false, error: reason });
    }).finally(() => {
      active--;
    }).catch(destroy);
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

export async function listen(server: Server, path: string): Promise<void> {
  // libuv may otherwise truncate an overlong Unix socket path.
  if (Buffer.byteLength(path) > 107 || path.includes("\0")) throw new Error(`invalid socket path: ${path}`);
  try {
    await unlink(path);
  } catch (error) {
    if (!isObject(error) || error["code"] !== "ENOENT") throw error;
  }
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // libuv binds synchronously. Restrict the initial socket mode before the callback.
    const mask = process.umask(0o117);
    try {
      server.listen(path, () => {
        server.off("error", reject);
        try {
          chmodSync(path, 0o660);
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error("cannot set socket permissions"));
        }
      });
    } finally {
      process.umask(mask);
    }
  });
}

export async function serve({ root, bots, handle, log, deadline = READ_DEADLINE }: {
  root: string;
  bots: readonly string[];
  handle: (bot: string, request: JsonObject) => Promise<JsonObject>;
  log: Log;
  deadline?: number;
}): Promise<Server[]> {
  const bindings: { path: string; server: Server }[] = [];
  for (const bot of bots) {
    const directory = join(root, "agent", bot);
    await mkdir(directory, { recursive: true });
    bindings.push({
      path: join(directory, "gh.sock"),
      server: createListener(bot, async (request) => handle(bot, request), log, deadline),
    });
  }
  try {
    for (const { server, path } of bindings) await listen(server, path);
  } catch (error) {
    for (const { server } of bindings) server.close();
    throw error;
  }
  return bindings.map(({ server }) => server);
}
