import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { config } from './config.ts';
import { Gallery, isRecord, registerIfPossible } from './manifest.ts';
import { grantPublisher, reviewerKey } from './review-access.ts';
import { requireDispatch } from './review-delivery.ts';
import { httpsOrigin, requireReviewEndpoint } from './review-endpoint.ts';
import { enableWorkerProxy, uploadReview } from './review-upload.ts';
import { feedbackNotifier, workerNotifier } from './review-worker.ts';
import { ReviewError, reviewKey, reviewPath } from './reviews.ts';
import { feedbackReceipt, grantGallery } from './feedback.ts';

function receipt(value: string) {
  const [repo, change, round, extra] = value.split('/');
  if (round === undefined || extra !== undefined || !/^[0-9a-f-]{36}$/u.test(round)) {
    throw new ReviewError('Expected a receipt in repo/change/round form.');
  }
  return { key: reviewKey(repo, change), round };
}

async function ticket(path: string): Promise<{ origin: string; token: string }> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new ReviewError('Could not read the publisher ticket.');
  }
  if (!isRecord(data) || typeof data['token'] !== 'string' || !/^[\w-]{43}$/u.test(data['token'])) {
    throw new ReviewError('Invalid publisher ticket.');
  }
  return { origin: httpsOrigin(data['origin']), token: data['token'] };
}

export async function submitCommand(path: string | undefined): Promise<void> {
  if (config.reviewTicket === undefined) throw new ReviewError('Set MEDIA_GALLERY_REVIEW_TICKET to the publisher ticket file.');
  const credentials = await ticket(config.reviewTicket);
  enableWorkerProxy();
  const input = path === undefined || path === '-' ? await stdin() : await readFile(path);
  const value = await uploadReview(credentials, input);
  const { key, round } = receipt(value);
  process.stdout.write(`Review: ${credentials.origin}${reviewPath(key, round)}\nReceipt: ${value}\n`);
  if (config.workerOrca !== undefined) await watchDecision(value);
}

async function watchDecision(value: string): Promise<void> {
  await startWatcher(['review-notify', value], `media-gallery review-notify ${value}`, 'decision');
}

async function startWatcher(args: string[], resume: string, what: string): Promise<boolean> {
  const script = process.argv[1];
  if (script === undefined) return false;
  const child = spawn(process.execPath, [...process.execArgv, script, ...args], { detached: true, stdio: 'ignore' });
  return new Promise<boolean>(resolve => {
    child.once('error', () => {
      process.stderr.write(`Could not start the Orca watcher. Run ${resume} in the submitting dispatch.\n`);
      resolve(false);
    });
    child.once('spawn', () => {
      child.unref();
      process.stdout.write(`To resume the ${what} watcher, run ${resume} in this dispatch.\n`);
      resolve(true);
    });
  });
}

export async function linkCommand(gallery: Gallery): Promise<void> {
  if (config.reviewTicket === undefined) throw new ReviewError('Set MEDIA_GALLERY_REVIEW_TICKET to the publisher ticket file.');
  const { origin, token } = await ticket(config.reviewTicket);
  registerIfPossible(gallery);
  enableWorkerProxy();
  const response = await fetch(`${origin}/api/gallery-links`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ slug: gallery.slug }),
  });
  const reply: unknown = await response.json();
  if (!response.ok || !isRecord(reply) || typeof reply['scope'] !== 'string' || typeof reply['page'] !== 'string') {
    throw new ReviewError(isRecord(reply) && typeof reply['error'] === 'string' ? reply['error'] : 'The hub refused the link.', response.status);
  }
  process.stdout.write(`linked ${gallery.slug} to ${reply['scope']}\nfeedback: ${reply['page']}\n`);
  const resume = `media-gallery --dir ${gallery.root} feedback-notify`;
  const watching = config.workerOrca !== undefined && await startWatcher(['--dir', gallery.root, 'feedback-notify'], resume, 'feedback');
  if (!watching) {
    process.stderr.write(`No feedback watcher is running, so the gallery shows the agent as unavailable and offers only copying. Run ${resume} in this Orca dispatch to receive feedback.\n`);
  }
}

export async function feedbackNotifyCommand(gallery: Gallery): Promise<void> {
  if (config.reviewTicket === undefined) throw new ReviewError('Set MEDIA_GALLERY_REVIEW_TICKET to the publisher ticket file.');
  const { origin, token } = await ticket(config.reviewTicket);
  await feedbackNotifier({ origin, token, slug: gallery.slug });
}

export async function printFeedbackResult(value: string): Promise<void> {
  const { slug, id } = feedbackReceipt(value);
  const origin = config.reviewOrigin !== undefined ? httpsOrigin(config.reviewOrigin)
    : config.reviewTicket !== undefined ? (await ticket(config.reviewTicket)).origin : requireReviewEndpoint().origin;
  enableWorkerProxy();
  const response = await fetch(`${origin}/api/gallery-feedback/${slug}/${id}`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const entry: unknown = await response.json();
  if (!response.ok || !isRecord(entry)) throw new ReviewError('Feedback is unavailable.');
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

export async function notifyCommand(value: string): Promise<void> {
  if (config.reviewTicket === undefined) throw new ReviewError('Set MEDIA_GALLERY_REVIEW_TICKET to the publisher ticket file.');
  const { origin, token } = await ticket(config.reviewTicket);
  const { key, round } = receipt(value);
  await workerNotifier({ token, endpoint: `${origin}/api/reviews/${key.repo}/${key.change}/${round}/notice` });
}

async function stdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new ReviewError('Cannot read the submission.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function printReviewAccess(): void {
  process.stdout.write(`${requireReviewEndpoint().origin}/reviews/#key=${reviewerKey()}\n`);
}

export async function printPublisherTicket(value: string, dispatch: string, galleryDir?: string): Promise<void> {
  const [repo, change, extra] = value.split('/');
  if (extra !== undefined) throw new ReviewError('Expected a publisher scope in repo/change form.');
  const key = reviewKey(repo, change);
  const { origin } = requireReviewEndpoint();
  await requireDispatch(dispatch);
  const publisher = { key, recipient: { dispatch, origin } };
  const token = grantPublisher(publisher);
  if (galleryDir !== undefined) {
    const grant = grantGallery(new Gallery(galleryDir), publisher);
    process.stderr.write(`Granted gallery ${grant.slug} (${grant.root}) to ${dispatch}.\n`);
  }
  process.stdout.write(`${JSON.stringify({ origin, token })}\n`);
}

export async function printReviewResult(value: string): Promise<void> {
  const { key, round } = receipt(value);
  const origin = config.reviewOrigin !== undefined ? httpsOrigin(config.reviewOrigin)
    : config.reviewTicket !== undefined ? (await ticket(config.reviewTicket)).origin : requireReviewEndpoint().origin;
  enableWorkerProxy();
  const response = await fetch(`${origin}/api/reviews/${key.repo}/${key.change}/${round}`, {
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  const entry: unknown = await response.json();
  if (!response.ok || !isRecord(entry)) throw new ReviewError('Review receipt is unavailable.');
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}
