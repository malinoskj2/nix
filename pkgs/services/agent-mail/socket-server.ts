import { chmodSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import type { Config } from "./config.ts";
import type { Mail } from "./mail.ts";
import { clip, isObject, MAX_LINE, parseRequest, Refused } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";

const MAX_REQUESTS = 4;
const READ_DEADLINE = 10_000;
const IDLE_TIMEOUT = 60_000;

async function readRequest(socket: Socket, deadline: number): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const expires = performance.now() + deadline;
    const timer = setTimeout(() => finish(new Refused("request not received in time")), deadline);

    function finish(error?: Error): void {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.pause();
      if (error) {
        reject(error);
        return;
      }
      try {
        const bytes = Buffer.concat(chunks);
        const newline = bytes.indexOf(10);
        const line = newline < 0 ? bytes : bytes.subarray(0, newline);
        const request = parseRequest(new TextDecoder("utf-8", { fatal: true }).decode(line) || "{}");
        if (!isObject(request)) throw new Refused("bad request: expected a JSON object");
        resolve(request);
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
      if (size > MAX_LINE) {
        finish(new Refused("request too long"));
        return;
      }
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

function createListener(agent: string, operation: Operation, log: Log, deadline: number): Server {
  let active = 0;
  return createServer({ allowHalfOpen: true }, (socket) => {
    const destroy = () => {
      socket.destroy();
    };
    socket.on("error", destroy);
    const respond = (reply: JsonObject): void => {
      socket.setTimeout(IDLE_TIMEOUT, destroy);
      socket.end(`${JSON.stringify(reply)}\n`, destroy);
    };
    if (active >= MAX_REQUESTS) {
      respond({ ok: false, error: "the mail broker is busy; try again shortly" });
      return;
    }

    active++;
    let request: JsonObject = {};
    void readRequest(socket, deadline).then(async (parsed) => {
      request = parsed;
      return operation(parsed);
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
}

async function listen(server: Server, path: string): Promise<void> {
  // libuv may otherwise truncate an overlong Unix socket path.
  if (Buffer.byteLength(path) > 107 || path.includes("\0")) throw new Error(`invalid mail socket path: ${path}`);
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
          reject(error instanceof Error ? error : new Error("cannot set mail socket permissions"));
        }
      });
    } finally {
      process.umask(mask);
    }
  });
}

export async function serve({ root, config, mail, log, deadline = READ_DEADLINE }: {
  root: string;
  config: Config;
  mail: Mail;
  log: Log;
  deadline?: number;
}): Promise<Server[]> {
  const bindings: { path: string; server: Server }[] = [
    { path: join(root, "control.sock"), server: createListener("control", async (request) => mail.grants.control(request), log, deadline) },
  ];
  for (const agent of Object.keys(config.agents)) {
    const directory = join(root, "agent", agent);
    await mkdir(directory, { recursive: true });
    bindings.push({
      path: join(directory, "mail.sock"),
      server: createListener(agent, async (request) => mail.agent(agent, request), log, deadline),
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
