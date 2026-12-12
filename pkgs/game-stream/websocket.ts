import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD = 8192;
// A slow viewer is dropped rather than queuing video in memory without bound.
const MAX_OUTGOING = 8 * 1024 * 1024;

export function acceptKey(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const header = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  if (len < 126) header[1] = len;
  else if (len < 65536) {
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export interface Frame {
  opcode: number;
  payload: Buffer;
}

export class FrameError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// Client frames only: masked, unfragmented, small.
export function decodeFrames(buffer: Buffer, maxPayload = MAX_PAYLOAD): { frames: Frame[]; rest: Buffer } {
  const frames: Frame[] = [];
  let buf = buffer;
  while (buf.length >= 2) {
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    if ((buf[1] & 0x80) === 0) throw new FrameError(1002, "unmasked client frame");
    if (!fin || opcode === 0) throw new FrameError(1003, "fragmented frames are not supported");
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) break;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) break;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(maxPayload)) throw new FrameError(1009, "frame too large");
      len = Number(big);
      off = 10;
    }
    if (len > maxPayload) throw new FrameError(1009, "frame too large");
    if (buf.length < off + 4 + len) break;
    const mask = buf.subarray(off, off + 4);
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i & 3];
    frames.push({ opcode, payload });
    buf = buf.subarray(off + 4 + len);
  }
  if (buf.length > maxPayload + 14) throw new FrameError(1009, "frame too large");
  return { frames, rest: buf };
}

export interface TextSocket {
  send(text: string): void;
  sendBinary(data: Buffer): void;
  close(code?: number, reason?: string): void;
  readonly closed: boolean;
  // Bytes written but not yet sent.
  readonly buffered: number;
}

export function acceptTextSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: { onText(text: string): void; onClose(): void },
  maxPayload = MAX_PAYLOAD,
): TextSocket | null {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || req.headers["sec-websocket-version"] !== "13") {
    socket.destroy();
    return null;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") socket.setNoDelay(true);

  let closed = false;
  let pending: Buffer = Buffer.from(head);
  let lastSeen = Date.now();

  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    handlers.onClose();
  };
  const close = (code = 1000, reason = "") => {
    if (closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    socket.end(encodeFrame(0x8, payload));
    setTimeout(() => socket.destroy(), 1000).unref();
    finish();
  };
  // A page that vanishes without closing must still release held keys.
  const heartbeat = setInterval(() => {
    if (Date.now() - lastSeen > 6000) {
      close(1001, "timeout");
      return;
    }
    socket.write(encodeFrame(0x9, Buffer.alloc(0)));
  }, 2000);

  const consume = (chunk: Buffer) => {
    if (closed) return;
    lastSeen = Date.now();
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let frames: Frame[];
    try {
      ({ frames, rest: pending } = decodeFrames(pending, maxPayload));
    } catch (err) {
      close(err instanceof FrameError ? err.code : 1002, "protocol error");
      return;
    }
    for (const frame of frames) {
      if (closed) return;
      if (frame.opcode === 0x8) close();
      else if (frame.opcode === 0x9) socket.write(encodeFrame(0xa, frame.payload));
      else if (frame.opcode === 0x1) handlers.onText(frame.payload.toString("utf8"));
      else if (frame.opcode !== 0xa) close(1003, "text frames only");
    }
  };

  socket.on("data", consume);
  // HTTP servers allow half-open sockets, so a client's FIN alone never emits "close".
  socket.on("end", () => {
    socket.end();
    finish();
  });
  socket.on("close", finish);
  socket.on("error", finish);
  if (pending.length) {
    const initial = pending;
    pending = Buffer.alloc(0);
    consume(initial);
  }

  return {
    send(text) {
      if (!closed) socket.write(encodeFrame(0x1, Buffer.from(text)));
    },
    sendBinary(data) {
      if (closed) return;
      if (socket.writableLength > MAX_OUTGOING) {
        close(1008, "too slow");
        return;
      }
      socket.write(encodeFrame(0x2, data));
    },
    close,
    get closed() {
      return closed;
    },
    get buffered() {
      return socket.writableLength;
    },
  };
}
