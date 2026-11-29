import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Response } from './http.ts';
import { authorizePublisher, authorizeReviewer } from './review-access.ts';
import { requirePublishingDispatch } from './review-delivery.ts';
import { receiveReview } from './review-upload.ts';
import { addFrameNote, claimWorkerNotice, decideReview, publicReview, readReview, recordWorkerNotice, ReviewError, reviewAsset, reviewIndex, reviewKey, reviewResult } from './reviews.ts';
import { isRecord } from './manifest.ts';

const limits = { body: 65_536 };
const json = 'application/json; charset=utf-8';
const fresh = { cache: 'no-store' };
const clientFiles = new Map([
  ['shared-review.js', 'text/javascript; charset=utf-8'],
  ['shared-compare.js', 'text/javascript; charset=utf-8'],
  ['shared-review-dom.js', 'text/javascript; charset=utf-8'],
  ['shared-review.css', 'text/css; charset=utf-8'],
]);
const pagePolicy = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

async function body(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json') throw new ReviewError('Expected application/json.', 415);
  if (Number(req.headers['content-length']) > limits.body) throw new ReviewError('Decision is too large.', 413);

  const chunks: Buffer[] = [];
  let bytes = 0;
  // Leave the stream intact on a size error so the response can close it.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new ReviewError('Invalid decision body.');
    bytes += chunk.length;
    if (bytes > limits.body) throw new ReviewError('Decision is too large.', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ReviewError('Invalid JSON.');
  }
}

async function mutate(req: IncomingMessage, res: Response, parts: string[]): Promise<void> {
  const [repo, change, round, action] = parts;
  if (parts.length === 4 && round !== undefined && action === 'notice') {
    await workerNotice(req, res, reviewKey(repo, change), round);
    return;
  }
  if (parts.length !== 4 || round === undefined || (action !== 'decision' && action !== 'notes')) {
    res.error(404, 'Review action not found.');
    return;
  }
  if (!authorizeReviewer(req.headers.authorization)) {
    throw new ReviewError('Open the reviewer access link to save decisions and notes.', 403);
  }
  const key = reviewKey(repo, change);
  const value = await body(req);
  const saved = action === 'decision' ? decideReview(key, round, value) : await addFrameNote(key, round, value);
  res.bytes(JSON.stringify(saved), json, { ...fresh, status: 201 });
}

async function workerNotice(req: IncomingMessage, res: Response, key: ReturnType<typeof reviewKey>, round: string): Promise<void> {
  const publisher = authorizePublisher(req.headers.authorization);
  if (publisher?.key.repo !== key.repo || publisher.key.change !== key.change) {
    throw new ReviewError('Notice access denied.', 403);
  }
  const value = await body(req);
  const dispatch = publisher.recipient.dispatch;
  if (!isRecord(value) || value['dispatch'] !== dispatch) throw new ReviewError('Notice access denied.', 403);
  if (value['action'] === 'claim') {
    await requirePublishingDispatch(dispatch);
    res.bytes(JSON.stringify(claimWorkerNotice(key, round, dispatch)), json, fresh);
  } else if (value['action'] === 'record') {
    res.bytes(JSON.stringify(recordWorkerNotice(key, round, dispatch, value)), json, fresh);
  } else throw new ReviewError('Invalid notice action.');
}

async function api(req: IncomingMessage, res: Response, parts: string[]): Promise<void> {
  if (req.method === 'POST') {
    await mutate(req, res, parts);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.unsupported();
    return;
  }
  const value = parts.length === 0 ? reviewIndex() : detail(parts);
  if (value === undefined) res.error(404, 'Review not found.');
  else res.bytes(JSON.stringify(value), json, fresh);
}

function detail(parts: string[]): unknown {
  const [repo, change, id] = parts;
  if (parts.length === 2) return publicReview(reviewKey(repo, change));
  if (parts.length === 3 && id !== undefined) return reviewResult(reviewKey(repo, change), id);
  return undefined;
}

async function page(res: Response, parts: string[]): Promise<void> {
  if (parts.length > 2) throw new ReviewError('Review not found.', 404);
  if (parts.length === 2 && !readReview(reviewKey(parts[0], parts[1]))) {
    throw new ReviewError('Review not found.', 404);
  }
  res.header('Content-Security-Policy', pagePolicy);
  res.header('Referrer-Policy', 'no-referrer');
  res.bytes(await readFile(join(import.meta.dirname, 'shared-review.html')), 'text/html; charset=utf-8', fresh);
}

async function media(res: Response, parts: string[]): Promise<void> {
  const [repo, change, id, file] = parts;
  const found = parts.length === 4 && id !== undefined && file !== undefined
    ? reviewAsset(reviewKey(repo, change), id, file) : undefined;
  if (!found) res.error(404, 'Media not found.');
  else await res.file(found.path, { visibility: 'review' });
}

export class ReviewRoutes {
  #uploads = 0;

  async #submit(req: IncomingMessage, res: Response): Promise<void> {
    if (req.method !== 'POST') {
      res.unsupported();
      return;
    }
    if (this.#uploads >= 4) throw new ReviewError('The gallery is busy receiving reviews.', 503);
    this.#uploads += 1;
    try {
      const receipt = await receiveReview(req, AbortSignal.timeout(10 * 60_000));
      res.bytes(JSON.stringify({ receipt }), json, { ...fresh, status: 201 });
    } finally {
      this.#uploads -= 1;
    }
  }

  async #route(req: IncomingMessage, res: Response, parts: string[]): Promise<boolean> {
    const [first, second] = parts;
    if (first === 'api' && second === 'reviews') {
      await api(req, res, parts.slice(2));
      return true;
    }
    if (first === 'api' && second === 'review-submissions' && parts.length === 2) {
      await this.#submit(req, res);
      return true;
    }
    const type = first !== undefined && parts.length === 1 ? clientFiles.get(first) : undefined;
    if (first !== 'reviews' && first !== 'review-media' && type === undefined) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') res.unsupported();
    else if (first === 'reviews') await page(res, parts.slice(1));
    else if (first === 'review-media') await media(res, parts.slice(1));
    else if (first !== undefined && type !== undefined) {
      res.bytes(await readFile(join(import.meta.dirname, first)), type, fresh);
    }
    return true;
  }

  async handle(req: IncomingMessage, res: Response, parts: string[]): Promise<boolean> {
    try {
      return await this.#route(req, res, parts);
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      res.header('Connection', 'close');
      res.error(error.status, error.message);
      return true;
    }
  }
}
