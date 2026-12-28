import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';
import { isRecord } from './manifest.ts';
import { dispatchId, receiptLedger, scopedRequestId } from './notices.ts';
import { callOrca, decoded } from './orca-lookup.ts';
import { noticeReceipt } from './review-delivery.ts';
import { ReviewError } from './review-error.ts';
import { enableWorkerProxy } from './review-upload.ts';

interface WorkerClaim {
  requestId: string;
  ledger: string;
  subject: string;
  body: string;
}

interface WorkerNotice {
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

async function requestNotice(notice: Omit<WorkerNotice, 'cli'>, value: object): Promise<Record<string, unknown>> {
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
  const { state, requestId, ledger, subject, body } = value;
  if (state !== 'send' || typeof requestId !== 'string' || !scopedRequestId.test(requestId)
    || typeof ledger !== 'string' || !receiptLedger.test(ledger)
    || typeof subject !== 'string' || typeof body !== 'string') {
    throw new ReviewError('Invalid notice response.');
  }
  return { requestId, ledger, subject, body };
}

async function send(notice: WorkerNotice, claim: WorkerClaim): Promise<void> {
  const shown = await callOrca(notice.cli, ['request-show', '--request', claim.requestId, '--json', '--full']);
  const receipt = noticeReceipt(shown, claim.requestId, notice.dispatch);
  if (receipt.ledger !== claim.ledger || (receipt.state !== 'absent' && receipt.state !== 'pending')) return;
  await callOrca(notice.cli, [
    'send', '--to', `dispatch:${notice.dispatch}`, '--type', 'question', '--subject', claim.subject,
    '--body-file', '-', '--payload', JSON.stringify({ galleryReceiptLedger: claim.ledger }), '--retry-request', claim.requestId, '--json', '--full',
  ], claim.body);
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
  if (reply['state'] === 'waiting' || reply['state'] === 'pending') return false;
  await send(notice, claimed(reply));
  const reconciled = await requestNotice(notice, { action: 'reconcile' });
  return reconciled['state'] === 'closed';
}

export async function feedbackNotifier(settings: { origin: string; token: string; slug: string }): Promise<void> {
  const cli = config.workerOrca;
  if (cli === undefined) throw new ReviewError('Run feedback-notify inside the Orca dispatch that linked the gallery.');
  const dispatch = await authenticatedDispatch(cli);
  enableWorkerProxy();
  const base = `${settings.origin}/api/gallery-feedback/${settings.slug}`;
  const deadline = Date.now() + 7 * 24 * 60 * 60_000;
  while (Date.now() < deadline) {
    try {
      const listed = await requestNotice({ endpoint: `${base}/pending`, token: settings.token, dispatch }, {});
      if (listed['state'] === 'closed') return;
      const pending = Array.isArray(listed['pending']) ? listed['pending'].filter(id => typeof id === 'string') : [];
      for (const id of pending) {
        await notifyOnce({ endpoint: `${base}/${encodeURIComponent(id)}/notice`, token: settings.token, cli, dispatch });
      }
    } catch (error) {
      if (!(error instanceof ReviewError) || error.status !== 503) throw error;
    }
    await delay(3000);
  }
}
