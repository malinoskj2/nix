import type { Socket } from "node:net";
import type { FileHandle } from "node:fs/promises";

export const MAX_HEADER = 1024 * 1024;
export const MAX_BUNDLE = 512 * 1024 * 1024;
export const SHA = /^[0-9a-f]{40}$/;

export class Refused extends Error {}
export class TimedOut extends Error {}

export function jsonObject(source: string, options: { readonly integerBundleSize?: true } = {}): Record<string, unknown> {
  const value: unknown = JSON.parse(source, (key: string, entry: unknown, token?: { source?: string }) => {
    if (options.integerBundleSize && key === "size" && typeof entry === "number"
        && !/^-?\d+$/.test(token?.source ?? "")) return null;
    return entry;
  });
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Refused("bad request: expected a JSON object");
  }
  return { ...value };
}

export class SocketReader {
  private readonly socket: Socket;
  private readonly chunks: AsyncIterator<unknown, undefined>;
  private readonly idleTimeout: number | undefined;
  private pending: Buffer = Buffer.alloc(0);

  constructor(socket: Socket, options: { readonly idleTimeout?: number } = {}) {
    this.idleTimeout = options.idleTimeout;
    this.socket = socket;
    this.chunks = socket.iterator({ destroyOnReturn: false });
  }

  async header(limit: number): Promise<string> {
    const parts: Buffer[] = [];
    let length = 0;

    for (let part = await this.next(); part.length > 0; part = await this.next()) {
      const newline = part.indexOf(10);
      if (newline >= 0) {
        this.pending = part.subarray(newline + 1);
        part = part.subarray(0, newline + 1);
      }
      length += part.length;
      if (length > limit) throw new Refused("request too long");
      parts.push(part);
      if (newline >= 0) break;
    }

    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, length));
  }

  async bundle(size: number, file: FileHandle): Promise<void> {
    let remaining = size;
    while (remaining > 0) {
      const part = await this.next();
      if (part.length === 0) throw new Refused("the bundle ended early");

      const length = Math.min(part.length, remaining);
      if (length < part.length) this.pending = part.subarray(length);
      for (let offset = 0; offset < length;) {
        const { bytesWritten } = await file.write(part, offset, length - offset);
        offset += bytesWritten;
      }
      remaining -= length;
    }
  }

  private async next(): Promise<Buffer> {
    if (this.pending.length > 0) {
      const part = this.pending;
      this.pending = Buffer.alloc(0);
      return part;
    }
    const read = this.chunks.next();
    const { value, done } = this.idleTimeout === undefined ? await read : await this.withTimeout(read, this.idleTimeout);
    if (done === true) return Buffer.alloc(0);
    if (!Buffer.isBuffer(value)) throw new TypeError("expected a binary socket stream");
    return value;
  }

  private async withTimeout<T>(read: Promise<T>, milliseconds: number): Promise<T> {
    let onTimeout: () => void = () => undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      onTimeout = () => reject(new TimedOut());
      this.socket.setTimeout(milliseconds, onTimeout);
    });
    try {
      return await Promise.race([read, timeout]);
    } finally {
      this.socket.setTimeout(0);
      this.socket.off("timeout", onTimeout);
    }
  }
}
