import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { config } from './config.ts';
import { isRecord } from './manifest.ts';
import { grantPublisher, reviewerKey } from './review-access.ts';
import { requireDispatch } from './review-delivery.ts';
import { httpsOrigin, requireReviewEndpoint } from './review-endpoint.ts';
import { enableWorkerProxy, uploadReview } from './review-upload.ts';
import { workerNotifier } from './review-worker.ts';
import { ReviewError, reviewKey, reviewPath } from './reviews.ts';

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
  const script = process.argv[1];
  if (script === undefined) return;
  const child = spawn(process.execPath, [...process.execArgv, script, 'review-notify', value], { detached: true, stdio: 'ignore' });
  await new Promise<void>(resolve => {
    child.once('error', () => {
      process.stderr.write(`Could not start the Orca watcher. Run media-gallery review-notify ${value} in the submitting dispatch.\n`);
      resolve();
    });
    child.once('spawn', () => {
      child.unref();
      process.stdout.write(`To resume the decision watcher, run media-gallery review-notify ${value} in this dispatch.\n`);
      resolve();
    });
  });
}

export async function notifyCommand(value: string): Promise<void> {
  if (config.reviewTicket === undefined) throw new ReviewError('Set MEDIA_GALLERY_REVIEW_TICKET to the publisher ticket file.');
  const { origin, token } = await ticket(config.reviewTicket);
  const { key, round } = receipt(value);
  await workerNotifier({ receipt: round, token, endpoint: `${origin}/api/reviews/${key.repo}/${key.change}/${round}/notice` });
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

export async function printPublisherTicket(value: string, dispatch: string): Promise<void> {
  const [repo, change, extra] = value.split('/');
  if (extra !== undefined) throw new ReviewError('Expected a publisher scope in repo/change form.');
  const key = reviewKey(repo, change);
  const { origin } = requireReviewEndpoint();
  await requireDispatch(dispatch);
  const token = grantPublisher({ key, recipient: { dispatch, origin } });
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
