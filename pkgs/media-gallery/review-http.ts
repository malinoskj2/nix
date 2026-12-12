import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Response } from './http.ts';
import { feedbackNotices, feedbackResult, linkGallery, pendingFeedback, publicFeedback, readLink, sendFeedback } from './feedback.ts';
import { authorizePublisher, authorizeReviewer } from './review-access.ts';
import { dispatchState, requirePublishingDispatch, workerNoticeAction } from './review-delivery.ts';
import { receiveReview } from './review-upload.ts';
import {
  addFrameNote, decideReview, publicReview, readReview, ReviewError, reviewAsset, reviewContainerOf, reviewIndex, reviewKey, reviewNotices,
  reviewResult,
} from './reviews.ts';
import { isRecord } from './manifest.ts';

const limits = { body: 65_536 };
const json = 'application/json; charset=utf-8';
const fresh = { cache: 'no-store' };
const clientFiles = new Map([
  ['shared-review.js', 'text/javascript; charset=utf-8'],
  ['shared-compare.js', 'text/javascript; charset=utf-8'],
  ['shared-review-dom.js', 'text/javascript; charset=utf-8'],
  ['shared-review.css', 'text/css; charset=utf-8'],
  ['shared-feedback.js', 'text/javascript; charset=utf-8'],
  ['annotate.js', 'text/javascript; charset=utf-8'],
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
  const action = value['action'];
  if (action !== 'claim' && action !== 'reconcile') throw new ReviewError('Invalid notice action.');
  res.bytes(JSON.stringify(await workerNoticeAction({ source: reviewNotices, container: reviewContainerOf(key), id: round, dispatch }, action)), json, fresh);
}

async function publisherDispatch(req: IncomingMessage): Promise<{ publisher: NonNullable<ReturnType<typeof authorizePublisher>>; value: Record<string, unknown> }> {
  const publisher = authorizePublisher(req.headers.authorization);
  if (publisher === undefined) throw new ReviewError('Ticket access denied.', 403);
  const value = await body(req);
  if (!isRecord(value) || (value['dispatch'] !== undefined && value['dispatch'] !== publisher.recipient.dispatch)) {
    throw new ReviewError('Ticket access denied.', 403);
  }
  return { publisher, value };
}

async function link(req: IncomingMessage, res: Response): Promise<void> {
  const { publisher, value } = await publisherDispatch(req);
  await requirePublishingDispatch(publisher.recipient.dispatch);
  const linked = await linkGallery(publisher, value, async dispatch => await dispatchState(dispatch) !== 'inactive');
  res.bytes(JSON.stringify(linked), json, { ...fresh, status: 201 });
}

function readFeedback(res: Response, parts: string[]): void {
  const [slug, id] = parts;
  const value = slug === undefined ? undefined : id === undefined ? publicFeedback(slug) : parts.length === 2 ? feedbackResult(slug, id) : undefined;
  if (value === undefined) res.error(404, 'Feedback not found.');
  else res.bytes(JSON.stringify(value), json, fresh);
}

async function postFeedback(req: IncomingMessage, res: Response, slug: string): Promise<void> {
  if (!authorizeReviewer(req.headers.authorization)) throw new ReviewError('Open the reviewer access link to send feedback.', 403);
  const value = await body(req);
  const target = readLink(slug);
  if (!target) throw new ReviewError('This gallery is not linked to an agent. Copy the feedback instead.', 409);
  const state = await dispatchState(target.dispatch);
  if (state === 'inactive') throw new ReviewError('The agent that linked this gallery has finished. Copy the feedback instead.', 409);
  if (state === 'unknown') throw new ReviewError('Orca could not confirm the agent is still working. Try again or copy the feedback.', 503);
  res.bytes(JSON.stringify(sendFeedback(slug, value)), json, { ...fresh, status: 201 });
}

async function feedbackWorker(req: IncomingMessage, res: Response, [slug, id, action]: [string, string, string | undefined]): Promise<void> {
  const { publisher, value } = await publisherDispatch(req);
  const { dispatch } = publisher.recipient;
  if (id === 'pending' && action === undefined) {
    const target = readLink(slug);
    const current = target?.dispatch === dispatch && target.repo === publisher.key.repo && target.change === publisher.key.change
      && await dispatchState(dispatch) !== 'inactive';
    res.bytes(JSON.stringify(current ? { state: 'linked', pending: pendingFeedback(slug, dispatch) } : { state: 'closed' }), json, fresh);
    return;
  }
  const notice = value['action'];
  if (action !== 'notice' || (notice !== 'claim' && notice !== 'reconcile')) throw new ReviewError('Invalid notice action.');
  res.bytes(JSON.stringify(await workerNoticeAction({ source: feedbackNotices, container: slug, id, dispatch }, notice)), json, fresh);
}

async function galleryFeedback(req: IncomingMessage, res: Response, parts: string[]): Promise<void> {
  const [slug, id, action] = parts;
  if (req.method === 'GET' || req.method === 'HEAD') readFeedback(res, parts);
  else if (req.method !== 'POST') res.unsupported();
  else if (slug === undefined || parts.length > 3) res.error(404, 'Feedback not found.');
  else if (id === undefined) await postFeedback(req, res, slug);
  else await feedbackWorker(req, res, [slug, id, action]);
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

async function feedbackPage(res: Response, parts: string[]): Promise<void> {
  if (parts.length !== 1 || parts[0] === undefined) throw new ReviewError('Gallery not found.', 404);
  publicFeedback(parts[0]);
  res.header('Content-Security-Policy', pagePolicy);
  res.header('Referrer-Policy', 'no-referrer');
  res.bytes(await readFile(join(import.meta.dirname, 'shared-feedback.html')), 'text/html; charset=utf-8', fresh);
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

  async #apiRoute(req: IncomingMessage, res: Response, [section, ...rest]: string[]): Promise<boolean> {
    if (section === 'reviews') await api(req, res, rest);
    else if (section === 'review-submissions' && rest.length === 0) await this.#submit(req, res);
    else if (section === 'gallery-links' && rest.length === 0) {
      if (req.method === 'POST') await link(req, res);
      else res.unsupported();
    } else if (section === 'gallery-feedback') await galleryFeedback(req, res, rest);
    else return false;
    return true;
  }

  async #route(req: IncomingMessage, res: Response, parts: string[]): Promise<boolean> {
    const [first] = parts;
    if (first === 'api') return this.#apiRoute(req, res, parts.slice(1));
    const type = first !== undefined && parts.length === 1 ? clientFiles.get(first) : undefined;
    if (first !== 'reviews' && first !== 'review-media' && first !== 'gallery-feedback' && type === undefined) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') res.unsupported();
    else if (first === 'reviews') await page(res, parts.slice(1));
    else if (first === 'gallery-feedback') await feedbackPage(res, parts.slice(1));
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
