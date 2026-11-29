import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';
import { isRecord } from './manifest.ts';
import { callOrca, decoded, errorCode, lookupNotice, messageId } from './review-delivery.ts';
import { dispatchId, ReviewError } from './reviews.ts';
import { enableWorkerProxy } from './review-upload.ts';

interface WorkerClaim {
  state: 'send' | 'recover';
  attempts: number;
  expired: boolean;
  subject: string;
  body: string;
}

interface WorkerNotice {
  receipt: string;
  endpoint: string;
  token: string;
  cli: string;
  dispatch: string;
}

async function authenticatedDispatch(cli: string): Promise<string> {
  const reply = await callOrca(cli, ['check', '--peek', '--json', '--full']);
  const result = decoded(reply.stdout)?.['result'];
  const id = isRecord(result) ? result['dispatchId'] : undefined;
  if (!reply.ok || typeof id !== 'string' || !dispatchId.test(id)) {
    throw new ReviewError('Orca could not confirm the active dispatch for this worker. Run review-notify from that dispatch.');
  }
  return id;
}

async function requestNotice(notice: WorkerNotice, value: object): Promise<Record<string, unknown>> {
  const response = await fetch(notice.endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${notice.token}` },
    body: JSON.stringify({ ...value, dispatch: notice.dispatch }),
  }).catch(() => { throw new ReviewError('The review hub is unavailable.', 503); });
  if (response.status >= 500) throw new ReviewError('The review hub or Orca is unavailable.', 503);
  const reply: unknown = await response.json();
  if (!response.ok || !isRecord(reply)) {
    const reason = isRecord(reply) && typeof reply['error'] === 'string' ? reply['error'] : 'Could not read the notice state.';
    throw new ReviewError(reason, response.status);
  }
  return reply;
}

function claimed(value: Record<string, unknown>): WorkerClaim {
  const { state, attempts, expired, subject, body } = value;
  if ((state !== 'send' && state !== 'recover') || typeof attempts !== 'number' || typeof expired !== 'boolean'
    || typeof subject !== 'string' || typeof body !== 'string') {
    throw new ReviewError('Invalid notice response.');
  }
  return { state, attempts, expired, subject, body };
}

type Result = { state: 'delivered'; message: string }
  | { state: 'retry' | 'undeliverable' | 'unknown'; error: string; unsent?: true };

async function send(notice: WorkerNotice, claim: WorkerClaim): Promise<Result> {
  const reply = await callOrca(notice.cli, [
    'send', '--to', `dispatch:${notice.dispatch}`, '--type', 'question', '--subject', claim.subject,
    '--body-file', '-', '--retry-request', notice.receipt, '--json', '--full',
  ], claim.body);
  const response = decoded(reply.stdout);
  const message = messageId(response?.['result']);
  if (reply.ok && message !== undefined) return { state: 'delivered', message };
  const error = response?.['error'] ?? decoded(reply.stderr)?.['error'];
  const code = errorCode(isRecord(error) ? error['code'] : undefined, 'orca_unavailable');
  const detail = isRecord(error) ? error['data'] : undefined;
  const unsent = claim.state === 'send' && isRecord(detail) && detail['requestSent'] === false;
  return { state: 'retry', error: code, ...(unsent ? { unsent: true } : {}) };
}

async function deliver(notice: WorkerNotice, claim: WorkerClaim): Promise<Result> {
  if (claim.state === 'send') return send(notice, claim);
  const receipt = await lookupNotice(notice.cli, notice.receipt);
  if (receipt.state === 'accepted') return { state: 'delivered', message: receipt.message };
  if (receipt.state === 'rejected') return { state: 'undeliverable', error: receipt.code };
  if (claim.expired) return { state: 'unknown', error: 'acceptance_unconfirmed' };
  if (receipt.state === 'pending') return send(notice, claim);
  return { state: 'retry', error: 'acceptance_unconfirmed' };
}

export async function workerNotifier(settings: Omit<WorkerNotice, 'cli' | 'dispatch'>): Promise<void> {
  const cli = config.workerOrca;
  if (cli === undefined) throw new ReviewError('Run review-notify inside the submitting Orca dispatch.');
  const dispatch = await authenticatedDispatch(cli);
  enableWorkerProxy();
  const notice = { ...settings, cli, dispatch };
  const deadline = Date.now() + 24 * 60 * 60_000;
  while (Date.now() < deadline) {
    try {
      if (await notifyOnce(notice)) return;
    } catch (error) {
      if (!(error instanceof ReviewError) || error.status !== 503) throw error;
    }
    await delay(2000);
  }
  throw new ReviewError('Decision watcher expired. Use review-result to read the saved decision.');
}

async function notifyOnce(notice: WorkerNotice): Promise<boolean> {
  const reply = await requestNotice(notice, { action: 'claim' });
  if (reply['state'] === 'closed') return true;
  if (reply['state'] === 'waiting') return false;
  const claim = claimed(reply);
  const result = await deliver(notice, claim);
  if (result.state === 'retry') process.stderr.write(`media-gallery: Orca notice ${notice.receipt}: ${result.error}\n`);
  await requestNotice(notice, { ...result, action: 'record', attempts: claim.attempts });
  return result.state !== 'retry';
}
