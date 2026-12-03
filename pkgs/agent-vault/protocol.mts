import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { chmodSync } from 'node:fs';

const requestLimit = 32 * 1024;
const replyLimit = 8 * 1024 * 1024;
const requestTimeout = 15_000;
export type JsonObject = Record<string, unknown>;

export class Rejected extends Error {}

export function object(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Rejected('expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

export function string(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0'))
    throw new Rejected('invalid text argument');
  return value;
}

export function name(value: unknown): string {
  const token = string(value, 64);
  if (!/^[a-z][a-z0-9_-]*$/.test(token)) throw new Rejected('invalid name');
  return token;
}

export function integer(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max)
    throw new Rejected('integer argument out of range');
  return value;
}

export function origin(value: unknown): string {
  const input = string(value, 255);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Rejected('an HTTPS origin is required');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.pathname !== '/' || url.search || url.hash || !url.hostname.includes('.'))
    throw new Rejected('an HTTPS origin is required');
  return url.origin;
}

function readLine(socket: Socket, limit: number, timeout: number): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks: Buffer[] = [];
    socket.setTimeout(timeout, () => socket.destroy(new Rejected('request timed out')));
    socket.on('error', reject);
    socket.on('close', () => reject(new Rejected('connection closed')));
    socket.on('data', (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const data = newline < 0 ? chunk : chunk.subarray(0, newline);
      bytes += data.length;
      if (bytes > limit) {
        socket.destroy(new Rejected('message too large'));
        return;
      }
      chunks.push(data);
      if (newline < 0) return;
      socket.setTimeout(0);
      socket.pause();
      try {
        resolve(object(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      } catch {
        reject(new Rejected('invalid JSON message'));
      }
    });
  });
}

export async function request(path: string, message: JsonObject, timeout = 75_000): Promise<unknown> {
  const socket = createConnection(path);
  try {
    socket.write(`${JSON.stringify(message)}\n`);
    const reply = await readLine(socket, replyLimit, timeout);
    if (reply['ok'] !== true) throw new Rejected(string(reply['error'], 250));
    return reply['result'];
  } finally {
    socket.destroy();
  }
}

export function listen(path: string, mode: number, handle: (message: JsonObject) => unknown): Promise<Server> {
  const server = createServer(async socket => {
    try {
      const message = await readLine(socket, requestLimit, requestTimeout);
      const result: unknown = await handle(message);
      socket.end(`${JSON.stringify({ ok: true, result })}\n`);
    } catch (error) {
      const message = error instanceof Rejected ? error.message : 'broker operation failed';
      socket.end(`${JSON.stringify({ ok: false, error: message })}\n`);
    }
  });
  server.maxConnections = 16;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      chmodSync(path, mode);
      resolve(server);
    });
  });
}
