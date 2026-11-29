import { createConnection } from "node:net";
import type { Socket } from "node:net";

export class BadFrame extends Error {}

function* lines(chunk: Buffer): Generator<{ part: Buffer; endsLine: boolean }> {
  let start = 0;
  while (start < chunk.length) {
    const newline = chunk.indexOf(10, start);
    const endsLine = newline !== -1;
    const end = endsLine ? newline + 1 : chunk.length;
    yield { part: chunk.subarray(start, end), endsLine };
    start = end;
  }
}

function requireFrameSize(length: number, max: number): void {
  if (length > max) throw new BadFrame("Frame exceeds byte limit");
}

export async function* frames(
  stream: Socket,
  max: number,
  ending: "newline" | "allow-eof" = "newline",
): AsyncGenerator<Buffer> {
  let chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new BadFrame("Expected a binary socket chunk");
    for (const { part, endsLine } of lines(chunk)) {
      length += part.length;
      requireFrameSize(length, max + Number(endsLine));
      chunks.push(part);
      if (!endsLine) continue;
      yield chunks.length === 1 ? part : Buffer.concat(chunks, length);
      chunks = [];
      length = 0;
    }
  }
  if (length === 0) return;
  if (ending === "allow-eof") yield Buffer.concat(chunks, length);
  else throw new BadFrame("Frame ended before newline");
}

export async function send(socket: Socket, frame: string | Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(frame, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function connectUnix(path: string, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const peer = createConnection({ path, ...(signal === undefined ? {} : { signal }) });
    peer.once("error", reject);
    peer.once("connect", () => resolve(peer));
  });
}

export function encode(frame: unknown): string {
  return `${JSON.stringify(frame)}\n`;
}
