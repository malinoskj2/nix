import type { Socket } from "node:net";
import { MAX_LINE, object, Refused } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

// Lines of JSON and raw bytes of a known length, one after another on the same socket.
export class Frames {
  private readonly socket: Socket;
  private readonly peer: string;
  private chunks: Buffer[] = [];
  private ended = false;
  private waiter: (() => void) | null = null;

  constructor(socket: Socket, peer: string) {
    this.socket = socket;
    this.peer = peer;
    const over = (): void => {
      this.ended = true;
      this.wake();
    };
    socket.pause();
    socket.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      socket.pause();
      this.wake();
    });
    socket.on("end", over);
    socket.on("error", over);
    socket.on("close", over);
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  private async more(): Promise<void> {
    if (this.ended) throw new Refused(`${this.peer} closed the connection early`);
    await new Promise<void>((resolve) => {
      this.waiter = resolve;
      this.socket.resume();
    });
  }

  async line(): Promise<JsonObject> {
    for (;;) {
      const whole = Buffer.concat(this.chunks);
      const newline = whole.indexOf(10);
      if (newline > MAX_LINE || (newline < 0 && whole.length > MAX_LINE)) throw new Refused("message too long");
      if (newline >= 0) {
        this.chunks = [whole.subarray(newline + 1)];
        try {
          return object(JSON.parse(whole.subarray(0, newline).toString("utf8")));
        } catch {
          throw new Refused(`${this.peer} sent invalid JSON`);
        }
      }
      this.chunks = [whole];
      await this.more();
    }
  }

  async *bytes(size: number): AsyncGenerator<Buffer> {
    let left = size;
    while (left > 0) {
      const chunk = this.chunks.shift();
      if (chunk === undefined) {
        await this.more();
        continue;
      }
      if (chunk.length > left) this.chunks.unshift(chunk.subarray(left));
      const part = chunk.subarray(0, left);
      left -= part.length;
      if (part.length > 0) yield part;
    }
  }

  async write(data: string | Buffer): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(data, (error) => {
        if (error) reject(new Refused(`${this.peer} closed the connection early`));
        else resolve();
      });
    });
  }

  async say(message: JsonObject): Promise<void> {
    return this.write(`${JSON.stringify(message)}\n`);
  }
}
