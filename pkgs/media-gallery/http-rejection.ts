import { maxHeaderSize, METHODS } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { config } from './config.ts';
import { hasCode } from './manifest.ts';

export const errorHtml = 'text/html;charset=utf-8';

export function unsupportedMessage(method: string): string {
  const quote = method.includes("'") ? '"' : "'";
  return `Unsupported method (${quote}${method}${quote})`;
}

export function unsupportedBody(message: string): string {
  const escaped = message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!DOCTYPE HTML>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <title>Error response</title>
    </head>
    <body>
        <h1>Error response</h1>
        <p>Error code: 501</p>
        <p>Message: ${escaped}.</p>
        <p>Error code explanation: 501 - Server does not support this operation.</p>
    </body>
</html>
`;
}

function unsupportedReply(method: string): string {
  const message = unsupportedMessage(method);
  const body = unsupportedBody(message);
  return `HTTP/1.1 501 ${message}\r\nServer: ${config.serverVersion}\r\nDate: ${new Date().toUTCString()}\r\n` +
    `Connection: close\r\nContent-Type: ${errorHtml}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

const badRequest = '400 Bad Request';
const headerOverflow = '431 Request Header Fields Too Large';
const empty = Buffer.alloc(0);
const methodPrefixLimit = Math.max(...METHODS.map(method => method.length));

interface RejectedRequest {
  buffer: Buffer;
  length: number;
}

function parseFailure(error: Error): { packet: Buffer; offset: number } | undefined {
  if (!hasCode(error, 'HPE_INVALID_METHOD') || !('rawPacket' in error) || !Buffer.isBuffer(error.rawPacket) ||
    !('bytesParsed' in error) || typeof error.bytesParsed !== 'number') return undefined;
  const offset = error.bytesParsed;
  if (offset < 0 || offset > error.rawPacket.length) return undefined;
  return { packet: error.rawPacket, offset };
}

class Connection {
  readonly #socket: Duplex;
  readonly #headersTimeout: number;
  #previous: Buffer | undefined = empty;
  #tail: Buffer | undefined = empty;
  #active = 0;
  #failure: RejectedRequest | undefined;
  #reply: string | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(socket: Duplex, headersTimeout: number) {
    this.#socket = socket;
    this.#headersTimeout = headersTimeout;
    // Retain only the unfinished line in case the native parser rejects a method in the next read.
    socket.prependListener('data', (chunk: Buffer) => this.#observe(chunk));
    socket.once('close', () => clearTimeout(this.#timer));
  }

  track(response: ServerResponse): void {
    this.#active += 1;
    response.once('finish', () => {
      this.#active -= 1;
      this.#flush();
    });
  }

  reject(method: string): void {
    this.#reply = unsupportedReply(method);
    this.#flush();
  }

  fail(error: Error): void {
    if (hasCode(error, 'ECONNRESET')) {
      this.#socket.destroy();
      return;
    }
    if (this.#failure !== undefined || this.#reply !== undefined || !this.#socket.writable) return;
    const invalid = parseFailure(error);
    if (!invalid) {
      this.#badRequest(hasCode(error, 'HPE_HEADER_OVERFLOW') ? headerOverflow : badRequest);
      return;
    }
    const { packet, offset } = invalid;
    // The parser offset locates the failed line even when earlier requests share this read.
    const start = offset === 0 ? 0 : packet.lastIndexOf(10, offset - 1) + 1;
    const prefix = start === 0 ? this.#previous : empty;
    if (!prefix) {
      this.#badRequest(badRequest);
      return;
    }
    const buffer = Buffer.allocUnsafe(maxHeaderSize);
    prefix.copy(buffer);
    this.#failure = { buffer, length: prefix.length };
    if (this.#headersTimeout > 0) {
      this.#timer = setTimeout(() => this.#badRequest(badRequest), this.#headersTimeout);
      this.#timer.unref();
    }
    this.#finishFailure(this.#failure, packet.subarray(start));
  }

  #observe(chunk: Buffer): void {
    if (this.#reply !== undefined) return;
    if (this.#failure !== undefined) {
      this.#finishFailure(this.#failure, chunk);
      return;
    }
    this.#previous = this.#tail;
    const newline = chunk.lastIndexOf(10);
    const last = chunk.subarray(newline + 1);
    const prefix = newline === -1 ? this.#tail : empty;
    if (last.length === 0) this.#tail = empty;
    else this.#tail = prefix && prefix.length + last.length <= methodPrefixLimit
      ? Buffer.concat([prefix, last]) : undefined;
  }

  #finishFailure(request: RejectedRequest, chunk: Buffer): void {
    const scan = Math.max(0, request.length - 3);
    request.length += chunk.copy(request.buffer, request.length);
    const text = request.buffer.subarray(0, request.length);
    const headersEnd = text.includes('\n\r\n', scan) || text.includes('\n\n', scan);
    if (!headersEnd) {
      if (request.length === maxHeaderSize) this.#badRequest(headerOverflow);
      return;
    }
    clearTimeout(this.#timer);
    const method = /^([!#$%&'*+.\w^`|~-]+) [^ \r\n]+ HTTP\/1\.[01]\r?\n/u.exec(text.toString('latin1'))?.[1];
    if (method === undefined) this.#badRequest(badRequest);
    else this.reject(method);
  }

  #badRequest(status: string): void {
    clearTimeout(this.#timer);
    this.#reply = `HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`;
    this.#flush();
  }

  #flush(): void {
    if (this.#active === 0 && this.#reply !== undefined && this.#socket.writable) this.#socket.end(this.#reply);
  }
}

export function installRequestRejection(server: Server): void {
  const connections = new WeakMap<Duplex, Connection>();
  server.on('connection', socket => { connections.set(socket, new Connection(socket, server.headersTimeout)); });
  server.prependListener('request', (req, response) => connections.get(req.socket)?.track(response));
  server.on('connect', (req, socket) => {
    // Node's HTTP shutdown no longer owns sockets passed to CONNECT handlers.
    if (socket instanceof Socket) socket.unref();
    connections.get(socket)?.reject(req.method ?? 'CONNECT');
  });
  server.on('clientError', (error, socket) => connections.get(socket)?.fail(error));
}
