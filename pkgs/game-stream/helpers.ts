export type CursorMessage =
  | { type: "cursor/image"; width: number; height: number; hotX: number; hotY: number; png: string }
  | { type: "cursor/at"; x: number; y: number; seq: number }
  | { type: "cursor/hidden" };

const MAX_CURSOR = 512;

// A line of wl-input-bridge's cursor report.
export function parseCursorLine(line: string): CursorMessage | null {
  if (line === "hidden") return { type: "cursor/hidden" };
  const at = /^at (-?\d{1,6}) (-?\d{1,6}) (\d{1,10})$/.exec(line);
  if (at) return { type: "cursor/at", x: Number(at[1]), y: Number(at[2]), seq: Number(at[3]) };
  const image = /^image (\d{1,4}) (\d{1,4}) (-?\d{1,4}) (-?\d{1,4}) ([A-Za-z0-9+/]+={0,2})$/.exec(line);
  if (!image) return null;
  const [width, height, hotX, hotY] = image.slice(1, 5).map(Number);
  return width > MAX_CURSOR || height > MAX_CURSOR ? null : { type: "cursor/image", width, height, hotX, hotY, png: image[5] };
}

export type StillKind = "S" | "D" | "P";

// wl-still's records: a kind, a length, then a size, changed rectangles, or a rectangle and its PNG.
export class StillSplitter {
  private pending: Buffer = Buffer.alloc(0);
  private readonly onRecord: (kind: StillKind, record: Buffer) => void;

  constructor(onRecord: (kind: StillKind, record: Buffer) => void) {
    this.onRecord = onRecord;
  }

  push(chunk: Buffer) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let at = 0;
    while (this.pending.length - at >= 5) {
      const kind = String.fromCharCode(this.pending[at]);
      const size = this.pending.readUInt32BE(at + 1);
      if ((kind !== "S" && kind !== "D" && kind !== "P") || size > 64 * 1024 * 1024) throw new Error("unreadable record from wl-still");
      if (this.pending.length - at < 5 + size) break;
      // What pages get: the kind, then the payload.
      this.onRecord(kind, Buffer.concat([this.pending.subarray(at, at + 1), this.pending.subarray(at + 5, at + 5 + size)]));
      at += 5 + size;
    }
    this.pending = this.pending.subarray(at);
  }
}
