import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { isLoopback } from "./config.ts";

export interface Outgoing {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | undefined;
  timeout: number;
  most: number;
  signal?: AbortSignal | undefined;
}

export interface Reply {
  status: number;
  body: Buffer;
  // From the last byte sent to the end of the answer.
  waited: number;
}

function start(url: URL, options: RequestOptions): ClientRequest {
  if (url.protocol === "https:") return httpsRequest(url, options);
  if (isLoopback(url)) return httpRequest(url, options);
  throw new TypeError(`the Colab broker only speaks https, not ${url.protocol}`);
}

// Node's fetch and WebSocket parse HTTP with WebAssembly, which the broker's --jitless leaves out.
// Redirects are answers like any other, so neither Google nor a machine can send the broker elsewhere.
export async function send(url: URL, { method = "GET", headers = {}, body, timeout, most, signal }: Outgoing): Promise<Reply> {
  const limit = AbortSignal.timeout(timeout);
  const either = signal === undefined ? limit : AbortSignal.any([limit, signal]);
  return new Promise((resolve, reject) => {
    const length = body === undefined ? {} : { "Content-Length": String(Buffer.byteLength(body)) };
    const outgoing = start(url, { method, headers: { ...headers, ...length }, signal: either });
    let sent = performance.now();
    outgoing.on("finish", () => {
      sent = performance.now();
    });
    outgoing.on("error", reject);
    outgoing.on("response", (incoming: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      incoming.on("error", reject);
      incoming.on("aborted", () => {
        reject(new Error(`${url.host} broke off its answer`));
      });
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > most) {
          outgoing.destroy(new Error(`${url.host} answered with more than ${most} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      incoming.on("end", () => {
        resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks), waited: performance.now() - sent });
      });
    });
    outgoing.end(body);
  });
}

const MAX_MESSAGE = 4 * 1024 * 1024;

export interface WebSocketHandlers {
  text: (data: string) => void;
  closed: (error: Error) => void;
}

export interface WebSocketLine {
  send: (text: string) => void;
  close: () => void;
}

function frame(opcode: number, payload: Buffer): Buffer {
  const head = payload.length < 126
    ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
    : Buffer.alloc(payload.length < 65536 ? 4 : 10);
  if (payload.length >= 126) {
    head[0] = 0x80 | opcode;
    if (payload.length < 65536) {
      head[1] = 0x80 | 126;
      head.writeUInt16BE(payload.length, 2);
    } else {
      head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(payload.length), 2);
    }
  }
  const mask = randomBytes(4);
  return Buffer.concat([head, mask, payload.map((byte, i) => byte ^ (mask[i % 4] ?? 0))]);
}

function receive(socket: Duplex, first: Buffer, { text, closed }: WebSocketHandlers): void {
  let pending = first;
  let message: Buffer[] = [];
  let size = 0;
  const take = (): boolean => {
    const [head, second] = pending;
    if (head === undefined || second === undefined) return false;
    const short = second & 0x7f;
    const offset = short === 127 ? 10 : short === 126 ? 4 : 2;
    if (pending.length < offset) return false;
    const length = short === 127 ? Number(pending.readBigUInt64BE(2)) : short === 126 ? pending.readUInt16BE(2) : short;
    if ((head & 0x70) !== 0 || (second & 0x80) !== 0) throw new Error("the machine sent a frame this client doesn't read");
    size += length;
    if (size > MAX_MESSAGE) throw new Error("the machine sent a message that is too long");
    if (pending.length < offset + length) {
      size -= length;
      return false;
    }
    const payload = pending.subarray(offset, offset + length);
    pending = pending.subarray(offset + length);
    const opcode = head & 0x0f;
    if (opcode >= 8) {
      size -= length;
      if (opcode === 8) throw new Error("the machine closed the connection");
      if (opcode === 9) socket.write(frame(10, payload));
      return true;
    }
    message.push(payload);
    if ((head & 0x80) !== 0) {
      const whole = Buffer.concat(message);
      message = [];
      size = 0;
      text(whole.toString("utf8"));
    }
    return true;
  };
  const read = (chunk: Buffer): void => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    try {
      while (take());
    } catch (error) {
      socket.destroy();
      closed(error instanceof Error ? error : new Error(String(error)));
    }
  };
  socket.on("data", read);
  socket.on("error", closed);
  socket.on("close", () => {
    closed(new Error("the machine closed the connection"));
  });
  read(Buffer.alloc(0));
}

export async function openWebSocket(url: URL, handlers: WebSocketHandlers, signal: AbortSignal): Promise<WebSocketLine> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const outgoing = start(url, {
      signal,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" },
    });
    outgoing.on("error", reject);
    outgoing.on("response", (incoming) => {
      incoming.destroy();
      reject(new Error(`the machine refused the connection with HTTP ${incoming.statusCode ?? 0}`));
    });
    outgoing.on("upgrade", (incoming, socket, head) => {
      const wanted = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      if (incoming.headers["sec-websocket-accept"] !== wanted) {
        socket.destroy();
        reject(new Error("the machine answered the connection wrongly"));
        return;
      }
      resolve({
        send: (text) => {
          socket.write(frame(1, Buffer.from(text)));
        },
        close: () => {
          socket.removeAllListeners("close");
          socket.end(frame(8, Buffer.alloc(0)), () => {
            socket.destroy();
          });
          // A dead connection never finishes its end.
          setTimeout(() => {
            socket.destroy();
          }, 5000).unref();
        },
      });
      receive(socket, head, handlers);
    });
    outgoing.end();
  });
}
