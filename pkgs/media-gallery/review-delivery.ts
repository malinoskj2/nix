import { execFile } from 'node:child_process';
import { config, GalleryError } from './config.ts';
import { isRecord } from './manifest.ts';
import { feedbackNotices } from './feedback.ts';
import { candidateNoticeId, claimNotice, dispatchId, grantWorkerNotice, receiptLedger, recordNotice, workerNoticeState } from './notices.ts';
import type { Notice, NoticeOutcome, NoticeRef } from './notices.ts';
import { ReviewError } from './review-error.ts';
import { reviewNotices } from './reviews.ts';

export async function callOrca(executable: string, args: string[], body?: string): Promise<{ stdout: string; stderr: string; ok: boolean }> {
  return new Promise(resolve => {
    const child = execFile(executable, ['orchestration', ...args], {
      timeout: 15_000, maxBuffer: 128 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => { resolve({ stdout, stderr, ok: error === null }); });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(body);
  });
}

export function decoded(data: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(data);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

async function hostOrca(args: string[]) {
  return callOrca(config.reviewOrca, [...args, '--environment', 'local']);
}

export async function dispatchState(dispatch: string): Promise<'active' | 'inactive' | 'unknown'> {
  const reply = await hostOrca(['worker-show', '--dispatch', dispatch, '--json', '--full']);
  const result = decoded(reply.stdout)?.['result'];
  const worker = isRecord(result) ? result['dispatch'] : undefined;
  if (!reply.ok || !isRecord(worker) || worker['id'] !== dispatch || typeof worker['status'] !== 'string') {
    return reply.stderr.includes('dispatch_not_found') ? 'inactive' : 'unknown';
  }
  return worker['status'] === 'dispatched' ? 'active' : 'inactive';
}

export async function requireDispatch(dispatch: string): Promise<void> {
  if (!dispatchId.test(dispatch)) throw new GalleryError('Expected an Orca dispatch ID.');
  if (await dispatchState(dispatch) !== 'active') {
    throw new GalleryError('Orca did not confirm an active dispatch for this publisher ticket.');
  }
}

export async function requirePublishingDispatch(dispatch: string): Promise<void> {
  const state = await dispatchState(dispatch);
  if (state === 'inactive') throw new ReviewError('This publisher ticket’s dispatch has settled. Use a ticket for the active dispatch.', 403);
  if (state === 'unknown') throw new ReviewError('Orca could not verify the publisher dispatch. Try again.', 503);
}

type Receipt = { ledger?: string | undefined } & ({ state: 'accepted'; message: string; subject: unknown; body: unknown; type: unknown } | { state: 'rejected'; code: string }
  | { state: 'pending' | 'absent' | 'unconfirmed' });

export async function lookupNotice(executable: string, id: string, dispatch: string, environment: string[] = []): Promise<Receipt> {
  const reply = await callOrca(executable, ['request-show', '--request', id, '--json', '--full', ...environment]);
  const result = decoded(reply.stdout)?.['result'];
  if (!reply.ok || !isRecord(result) || result['requestId'] !== id) return { state: 'unconfirmed' };
  const stamp = result['galleryReceiptLedger'];
  const ledger = typeof stamp === 'string' && receiptLedger.test(stamp) ? stamp : undefined;
  if (result['state'] === 'absent') return { state: 'absent', ledger };
  if (result['method'] !== 'orchestration.send') return { state: 'unconfirmed' };
  if (result['state'] === 'pending') return { state: 'pending', ledger };
  if (result['state'] !== 'completed') return { state: 'unconfirmed' };
  const receipt = result['receipt'];
  const lifecycle = isRecord(receipt) ? receipt['lifecycle'] : undefined;
  if (isRecord(lifecycle) && lifecycle['action'] === 'rejected') {
    return { state: 'rejected', code: errorCode(lifecycle['code'], 'orca_rejected_notice'), ledger };
  }
  const message = isRecord(receipt) ? receipt['message'] : undefined;
  if (!isRecord(message) || message['to_handle'] !== `dispatch:${dispatch}`
    || typeof message['id'] !== 'string' || !/^msg_[\w-]{1,128}$/u.test(message['id'])) return { state: 'unconfirmed' };
  return { state: 'accepted', message: message['id'], subject: message['subject'], body: message['body'], type: message['type'], ledger };
}

function errorCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z_]{1,80}$/u.test(value) ? value : fallback;
}

async function hostReceipt(id: string, dispatch: string) {
  return lookupNotice(config.reviewOrca, id, dispatch, ['--environment', 'local']);
}

function receiptOutcome(notice: Notice, receipt: Receipt): NoticeOutcome {
  if (notice.identity === undefined || receipt.ledger === notice.identity.ledger) {
    if (receipt.state === 'accepted' && (notice.identity === undefined ||
      (receipt.subject === notice.message.subject && receipt.body === notice.message.body && receipt.type === 'question'))) {
      return { kind: 'delivered', message: receipt.message };
    }
    if (receipt.state === 'rejected') return { kind: 'undeliverable', code: receipt.code };
  }
  return { kind: notice.expired ? 'unknown' : 'retry', code: 'acceptance_unconfirmed' };
}

async function reconcileNotice(notice: Notice): Promise<NoticeOutcome> {
  if (!notice.mayHaveSent) return { kind: 'undeliverable', code: notice.legacy ? 'legacy_sender_unsupported' : 'delivery_window_expired' };
  return receiptOutcome(notice, await hostReceipt(notice.identity?.requestId ?? notice.round, notice.dispatch));
}

export async function workerNoticeAction(ref: NoticeRef, action: 'claim' | 'reconcile'): Promise<object> {
  const { id: round, dispatch } = ref;
  const notice = workerNoticeState(ref);
  if ('state' in notice) return notice;

  if (!notice.mayHaveSent && (action === 'reconcile' || notice.expired)) return { state: 'pending' };
  const previousAttempt = notice.mayHaveSent && notice.identity === undefined;
  const id = previousAttempt ? round : (notice.identity?.requestId ?? candidateNoticeId(ref));
  const receipt = await hostReceipt(id, dispatch);
  if (notice.mayHaveSent) {
    const outcome = receiptOutcome(notice, receipt);
    recordNotice(notice, outcome);
    const updated = workerNoticeState(ref);
    if ('state' in updated) return updated;
  }
  if (action === 'reconcile' || notice.expired || previousAttempt) return { state: 'pending' };

  return authorizeGrant(notice, id, receipt);
}

async function authorizeGrant(notice: Notice, id: string, receipt: Receipt): Promise<object> {
  const { dispatch } = notice;
  // Only the patched Orca ledger can distinguish a recent absent receipt from a pruned one.
  if (receipt.ledger === undefined) {
    if (!notice.mayHaveSent) recordNotice(notice, { kind: 'retry', code: 'receipt_ledger_unavailable' });
    return { state: 'pending' };
  }
  if ((receipt.state !== 'absent' && receipt.state !== 'pending')
    || (notice.identity !== undefined && notice.identity.ledger !== receipt.ledger)) return { state: 'pending' };

  if (notice.identity === undefined) {
    if (receipt.state !== 'absent') return { state: 'pending' };
    await requirePublishingDispatch(dispatch);
  } else if (await dispatchState(dispatch) !== 'active') {
    return { state: 'pending' };
  }
  return grantWorkerNotice(notice, { requestId: id, ledger: receipt.ledger });
}

export function startDelivery(): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function tick(): Promise<void> {
    try {
      const notice = claimNotice([reviewNotices, feedbackNotices], Date.now());
      if (notice !== undefined) {
        const outcome = await reconcileNotice(notice);
        recordNotice(notice, outcome);
        if (outcome.kind !== 'delivered') {
          process.stderr.write(`media-gallery: ${notice.source.name} notice ${notice.round}, attempt ${notice.attempts}: ${outcome.code}\n`);
        }
      }
    } catch (error) {
      process.stderr.write(`media-gallery: could not process review notifications: ${String(error)}\n`);
    }
    if (!stopped) timer = setTimeout(() => { void tick(); }, 1000);
  }

  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
