import { open, readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { Server as TlsServer, ServerOptions } from 'node:https';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { OpenedFile } from './approval.ts';
import { config } from './config.ts';
import { feedbackLink } from './feedback.ts';
import { errorHtml, installRequestRejection, unsupportedBody, unsupportedMessage } from './http-rejection.ts';
import { json } from './json.ts';
import { hasCode, registered, registeredGalleries, sha1 } from './manifest.ts';
import type { Gallery, Kind } from './manifest.ts';
import { contentType, Thumbnails } from './media.ts';
import { ReviewRoutes } from './review-http.ts';
import { reviewIndex } from './reviews.ts';
import { openMedia } from './served-media.ts';

export function parseRange(header: string | undefined, size: number): [number, number] | undefined {
  if (header === undefined) return undefined;
  const [, first = '', endText = ''] = /^\s*bytes=(\d*)-(\d*)\s*$/u.exec(header) ?? [];
  if (first === '' && endText === '') return undefined;
  const last = size - 1;
  const start = first === '' ? Math.max(0, size - Number(endText)) : Number(first);
  const end = first !== '' && endText !== '' ? Math.min(Number(endText), last) : last;
  if (!size || start >= size || start > end) throw new RangeError('unsatisfiable range');
  return [start, end];
}

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#x27;');
}

function localTime(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const digits = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${digits(date.getMonth() + 1)}-${digits(date.getDate())} ${digits(date.getHours())}:${digits(date.getMinutes())}`;
}

function safeLog(text: string): string {
  return Array.from(text, character => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? `\\x${code.toString(16).padStart(2, '0')}` : character;
  }).join('');
}

function hubIndex(reviewOrigin: string | undefined): string {
  const reviews = reviewOrigin === undefined ? '' : `<p><a href="${escapeHtml(reviewOrigin)}/reviews/">Needs review (${reviewIndex().filter(review => review.status === 'pending').length})</a></p>`;
  const rows = registeredGalleries().map(({ gallery, data }) => {
    const review = data.items.filter(item => item.status === 'review').length;
    const counts = `${data.items.length} items${review ? `, ${review} to review` : ''}`;
    return `<li><a href="g/${escapeHtml(gallery.slug)}/">${escapeHtml(data.title || gallery.slug)}</a><span>${counts} · ${localTime(data.updated)}</span><small>${escapeHtml(gallery.root)}</small></li>`;
  });
  const body = rows.join('') || '<li>No galleries yet.</li>';
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Galleries</title>
<style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;max-width:48rem;margin:0 auto;padding:1.5rem 1rem}
ul{list-style:none;padding:0}li{padding:.75rem 0;border-bottom:1px solid #8884}a{font-weight:600;font-size:1.1rem}
span,small{display:block;opacity:.7}small{font-family:ui-monospace,monospace;font-size:.75rem;overflow-wrap:anywhere}</style>
</head><body><h1>Galleries</h1>${reviews}<ul>${body}</ul></body></html>`;
}

const html = 'text/html; charset=utf-8';

interface FileOptions {
  type?: string;
  attachment?: boolean;
  untrusted?: boolean;
}

export class Response {
  readonly #req: IncomingMessage;
  readonly #res: ServerResponse;

  constructor(req: IncomingMessage, res: ServerResponse) {
    this.#req = req;
    this.#res = res;
    const connection = req.headers.connection?.toLowerCase();
    res.shouldKeepAlive = connection === 'keep-alive' || (connection !== 'close' && req.httpVersion === '1.1');
    res.removeHeader('Connection');
    res.setHeader('Server', config.serverVersion);
    res.setHeader('Date', new Date().toUTCString());
    res.on('finish', () => {
      if (res.statusCode < 400) return;
      const date = new Date().toLocaleString('en-GB', {
        year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).replace(/(\d+) (\w+) (\d+), /u, '$1/$2/$3 ');
      const line = safeLog(`${req.method ?? ''} ${req.url ?? ''} HTTP/${req.httpVersion}`);
      process.stderr.write(`${req.socket.remoteAddress} - - [${date}] "${line}" ${res.statusCode} -\n`);
    });
  }

  empty(status: number, headers: Record<string, string> = {}): void {
    this.#res.writeHead(status, { ...headers, 'Content-Length': '0' }).end();
  }

  header(name: string, value: string): void {
    this.#res.setHeader(name, value);
  }

  bytes(payload: string | Buffer, type: string, options: { status?: number; cache?: string; etag?: string } = {}): void {
    const headers: Record<string, string | number> = { 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload) };
    if (options.cache !== undefined) headers['Cache-Control'] = options.cache;
    if (options.etag !== undefined) headers['ETag'] = options.etag;
    this.#res.writeHead(options.status ?? 200, headers);
    this.#res.end(this.#req.method === 'HEAD' ? undefined : payload);
  }

  error(status: number, message: string): void {
    this.bytes(json({ error: message }), 'application/json', { status, cache: 'no-cache' });
  }

  unsupported(): void {
    this.#res.setHeader('Connection', 'close');
    const message = unsupportedMessage(this.#req.method ?? '');
    this.#res.statusMessage = message;
    this.bytes(unsupportedBody(message), errorHtml, { status: 501 });
  }

  async file(path: string, options: FileOptions = {}): Promise<void> {
    const handle = await open(path);
    try {
      await this.#sendFile({ handle, path, size: (await handle.stat()).size, options });
    } finally {
      await handle.close();
    }
  }

  async media({ handle, path, stat }: OpenedFile, options: Omit<FileOptions, 'untrusted'> = {}): Promise<void> {
    await this.#sendFile({ handle, path, size: Number(stat.size), options: { ...options, untrusted: true } });
  }

  async #sendFile({ handle, path, size, options }: { handle: FileHandle; path: string; size: number; options: FileOptions }): Promise<void> {
    let range: [number, number] | undefined;
    try {
      range = parseRange(this.#req.headers.range, size);
    } catch {
      this.empty(416, { 'Content-Range': `bytes */${size}` });
      return;
    }
    const [start, end] = range ?? [0, size - 1];
    const length = Math.max(0, end - start + 1);
    const headers: Record<string, string | number> = {
      'Content-Type': options.type ?? contentType(path),
      'Content-Length': length,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400',
    };
    if (options.untrusted === true) {
      headers['Content-Security-Policy'] = "sandbox; default-src 'none'";
      headers['X-Content-Type-Options'] = 'nosniff';
    }
    if (options.attachment) {
      const name = encodeURIComponent(basename(path)).replaceAll(/[!'()*]/gu, character =>
        `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${name}`;
    }
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    this.#res.writeHead(range ? 206 : 200, headers);
    if (this.#req.method === 'HEAD' || !length) {
      this.#res.end();
      return;
    }
    await pipeline(handle.createReadStream({ start, end, highWaterMark: 1 << 20, autoClose: false }), this.#res);
  }
}

function requestTarget(raw: string): { path: string; query: URLSearchParams } {
  const target = raw.replace(/^\/{2,}/u, '/').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu, '');
  const [path = '', query = ''] = (target.split('#', 1)[0] ?? '').split(/\?(.*)/su, 2);
  return { path, query: new URLSearchParams(query) };
}

interface Request {
  readonly parts: string[];
  readonly query: URLSearchParams;
  readonly match: string | undefined;
  readonly response: Response;
  readonly reviewOrigin?: string | undefined;
}

async function sendThumbnail(gallery: Gallery, source: { media: OpenedFile; kind: Kind }, response: Response, thumbs: Thumbnails): Promise<void> {
  const path = await thumbs.get(gallery.thumbs, source.media, source.kind);
  const thumb = path === undefined ? undefined : await openMedia(path);
  if (thumb === undefined) {
    response.error(404, 'no thumbnail');
    return;
  }
  try {
    await response.media(thumb, { type: 'image/jpeg' });
  } finally {
    await thumb.handle.close();
  }
}

async function sendItem(gallery: Gallery, target: { id: string; kind: 'media' | 'thumb' }, request: Request, thumbs: Thumbnails): Promise<void> {
  const { response, query } = request;
  const item = gallery.read().items.find(entry => entry.id === target.id);
  const media = item && await openMedia(item.path, gallery.folder);
  if (!media) {
    response.error(404, 'not found');
    return;
  }
  try {
    if (target.kind === 'thumb') await sendThumbnail(gallery, { media, kind: item.kind }, response, thumbs);
    else await response.media(media, { attachment: query.getAll('dl').some(value => value.length > 0) });
  } finally {
    await media.handle.close();
  }
}

async function galleryPage(name: string | undefined, response: Response): Promise<boolean> {
  if (name === undefined || name === 'index.html') response.bytes(await readFile(config.template), html, { cache: 'no-cache' });
  else if (name === 'favicon.ico') response.bytes('', 'image/x-icon');
  else if (name === 'annotate.js' || name === 'draft-key.js' || name === 'carousel.js') {
    response.bytes(await readFile(join(import.meta.dirname, name)), 'text/javascript; charset=utf-8', { cache: 'no-cache' });
  } else if (name === 'carousel.css') {
    response.bytes(await readFile(join(import.meta.dirname, name)), 'text/css; charset=utf-8', { cache: 'no-cache' });
  } else return false;
  return true;
}

function galleryApi(gallery: Gallery, { match, response, reviewOrigin }: Request): void {
  const view = gallery.view();
  const link = reviewOrigin === undefined ? undefined : feedbackLink(gallery.slug);
  if (link) Object.assign(view, { feedback: link });
  const payload = json(view);
  const etag = `"${sha1(payload)}"`;
  if (match === etag) response.empty(304, { ETag: etag });
  else response.bytes(payload, 'application/json', { cache: 'no-cache', etag });
}

async function galleryRoute(gallery: Gallery, request: Request, thumbs: Thumbnails): Promise<void> {
  const { parts, response } = request;
  const [kind, id] = parts;
  if (parts.length < 2 && await galleryPage(kind, response)) return;
  if (parts.length !== 2 || id === undefined) {
    response.error(404, 'not found');
    return;
  }
  if (kind === 'api' && id === 'gallery') {
    galleryApi(gallery, request);
    return;
  }
  if (kind === 'media' || kind === 'thumb') {
    await sendItem(gallery, { id, kind }, request, thumbs);
    return;
  }
  if (kind === 'fonts' && /^[a-z0-9-]+\.woff2$/u.test(id)) {
    await response.file(join(config.fonts, id), { type: 'font/woff2' });
    return;
  }
  response.error(404, 'not found');
}

interface ServerGalleries {
  thumbs: Thumbnails;
  local: Gallery | undefined;
  reviewOrigin: string | undefined;
}

function redirectReview(response: Response, path: string, kind: string | undefined, origin: string | undefined): boolean {
  if (origin === undefined || (kind !== 'reviews' && kind !== 'review-media')) return false;
  response.empty(308, { Location: new URL(path, origin).href });
  return true;
}

async function route(req: IncomingMessage, response: Response, { thumbs, local, reviewOrigin }: ServerGalleries): Promise<void> {
  const { path, query } = requestTarget(req.url ?? '');
  const parts = path.split('/').filter(Boolean);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    response.unsupported();
    return;
  }
  const match = req.headers['if-none-match'];
  if (local) {
    await galleryRoute(local, { parts, query, match, response }, thumbs);
    return;
  }
  if (!parts.length) {
    response.bytes(hubIndex(reviewOrigin), html, { cache: 'no-cache' });
    return;
  }
  const [kind, slug, ...rest] = parts;
  if (redirectReview(response, path, kind, reviewOrigin)) return;
  const found = kind === 'g' && slug !== undefined ? registered(slug) : undefined;
  if (found) {
    if (!rest.length && !path.endsWith('/')) response.empty(301, { Location: `/g/${slug}/` });
    else await galleryRoute(found, { parts: rest, query, match, response, reviewOrigin }, thumbs);
  } else if (kind === 'favicon.ico' && parts.length === 1) response.bytes('', 'image/x-icon');
  else response.error(404, 'not found');
}

function listener(handle: (req: IncomingMessage, response: Response) => Promise<void>): RequestListener {
  return (req, res) => {
    const response = new Response(req, res);
    void handle(req, response).catch((error: unknown) => {
      if (res.destroyed || hasCode(error, 'EPIPE') || hasCode(error, 'ECONNRESET')) return;
      if (hasCode(error, 'ENOENT') && !res.headersSent) response.error(404, 'not found');
      else {
        process.stderr.write(`${String(error)}\n`);
        res.destroy();
      }
    });
  };
}

export function galleryServer(gallery?: Gallery, reviewOrigin?: () => string | undefined): Server {
  const thumbs = new Thumbnails();
  const server = createServer({ keepAliveTimeout: 0 }, listener(async (req, res) => {
    await route(req, res, { thumbs, local: gallery, reviewOrigin: reviewOrigin?.() });
  }));
  installRequestRejection(server);
  server.once('close', () => thumbs.close());
  return server;
}

export function reviewServer(tls: ServerOptions): TlsServer {
  const reviews = new ReviewRoutes();
  return createTlsServer({ ...tls, minVersion: 'TLSv1.2', keepAliveTimeout: 0 }, listener(async (req, res) => {
    const { path } = requestTarget(req.url ?? '');
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 0 && (req.method === 'GET' || req.method === 'HEAD')) {
      res.empty(302, { Location: '/reviews/' });
      return;
    }
    if (!await reviews.handle(req, res, parts)) res.error(404, 'not found');
  }));
}
