import { createReadStream } from "node:fs";
import { chmod, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import { OUTPUT_SLOTS } from "./config.ts";
import type { Fal, ResultReply } from "./fal.ts";
import { caller, clip, isObject, MAX_REQUEST, Refused } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";

const MAX_ACTIVE = 8;
const READ_DEADLINE = 60_000;

async function readRequest(socket: Socket, deadline: number): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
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
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(newline < 0 ? bytes : bytes.subarray(0, newline)));
        if (!isObject(value)) throw new Refused("bad request: expected a JSON object");
        resolve(value);
      } catch (cause) {
        reject(cause instanceof Refused ? cause : new Refused("bad request: invalid JSON"));
      }
    }
    function onData(chunk: Buffer): void {
      size += chunk.length;
      if (size > MAX_REQUEST) {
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

async function write(socket: Socket, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function sendResult(socket: Socket, result: ResultReply): Promise<void> {
  try {
    const files = result.files.map(({ name, size, url }) => ({ name, size, url }));
    await write(socket, `${JSON.stringify({ ...result.reply, files })}\n`);
    for (const file of result.files) await pipeline(createReadStream(file.path), socket, { end: false });
    socket.end();
  } finally {
    await result.cleanup();
  }
}

function describe(error: unknown): string {
  const parts: string[] = [];
  for (let current = error, depth = 0; current !== undefined && current !== null && depth < 4; depth++) {
    parts.push(current instanceof Error ? `${current.name}: ${current.message}` : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join(" <- ");
}

async function dispatch(fal: Fal, request: JsonObject, pid: number | null, allowance: string | null): Promise<JsonObject | ResultReply> {
  switch (request["op"]) {
    case "models": return fal.models(allowance);
    case "list": return fal.list(request["limit"]);
    case "submit": return fal.submit(request, caller(request["caller"], pid), allowance);
    case "status": return fal.status(request);
    case "manifest": return fal.manifest(request);
    case "output":
    case "result": return fal.result(request);
    case "cancel": return fal.cancel(request);
    default: throw new Refused(`unknown op ${clip(request["op"], 20)}`);
  }
}

// `allowance` names the allowance whose socket this listener serves: which socket a connection
// arrives on is the only proof of it, since only that allowance's sandboxes have it mounted.
export function createListener(
  fal: Fal, log: Log, peerPid: (socket: Socket) => number | null, deadline = READ_DEADLINE, allowance: string | null = null,
): Server {
  let active = 0;
  let staging = 0;
  return createServer({ allowHalfOpen: true }, (socket) => {
    const destroy = () => {
      socket.destroy();
    };
    socket.on("error", destroy);
    const respond = (reply: JsonObject): void => {
      socket.end(`${JSON.stringify(reply)}\n`, destroy);
    };
    if (active >= MAX_ACTIVE) {
      respond({ ok: false, error: "the fal broker is busy; try again shortly" });
      return;
    }
    let slots = 0;
    active++;
    let request: JsonObject = {};
    const pid = peerPid(socket);
    void readRequest(socket, deadline).then(async (parsed) => {
      request = parsed;
      if (parsed["op"] === "output" || parsed["op"] === "result") {
        const needed = parsed["op"] === "output" ? OUTPUT_SLOTS : 1;
        if (staging + needed > MAX_ACTIVE) throw new Refused("the fal broker is busy. Try again shortly");
        slots = needed;
        staging += slots;
      }
      const reply = await dispatch(fal, parsed, pid, allowance);
      if ("cleanup" in reply) await sendResult(socket, reply as ResultReply);
      else respond(reply);
    }).catch((error: unknown) => {
      const internal = !(error instanceof Refused);
      const reason = internal ? `internal error: ${fal.redact(describe(error))}` : (error as Refused).message;
      log({
        event: "refused", op: clip(request["op"], 20), pid, allowance, error: clip(reason, 600),
        ...(internal && error instanceof Error && error.stack ? { stack: fal.redact(error.stack).slice(0, 4000) } : {}),
      });
      if (!socket.destroyed) respond({ ok: false, error: reason });
    }).finally(() => {
      staging -= slots;
      active--;
    });
  });
}

export async function listen(server: Server, path: string): Promise<void> {
  if (Buffer.byteLength(path) > 107 || path.includes("\0")) throw new Error(`invalid fal socket path: ${path}`);
  try {
    await unlink(path);
  } catch (error) {
    if (!isObject(error) || error["code"] !== "ENOENT") throw error;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const mask = process.umask(0o117);
    try {
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(mask);
    }
  });
  await chmod(path, 0o660);
}
