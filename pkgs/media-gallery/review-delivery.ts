import { execFile } from 'node:child_process';
import { config, GalleryError } from './config.ts';
import { isRecord } from './manifest.ts';
import { claimNotice, dispatchId, markNoticeSending, recordNotice, ReviewError, reviewPath } from './reviews.ts';
import type { NoticeOutcome, ReviewNotice } from './reviews.ts';

async function hostOrca(args: string[], body?: string): Promise<{ stdout: string; stderr: string; ok: boolean }> {
  return new Promise(resolve => {
    const child = execFile(config.reviewOrca, ['orchestration', ...args, '--environment', 'local'], {
      timeout: 15_000, maxBuffer: 128 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => { resolve({ stdout, stderr, ok: error === null }); });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(body);
  });
}

function decoded(data: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(data);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

async function dispatchState(dispatch: string): Promise<'active' | 'inactive' | 'unknown'> {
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

function noticeBody(notice: ReviewNotice): string {
  const approved = notice.decision.kind === 'approved';
  const selected = notice.label === undefined ? '' : `\n${approved ? 'Approved option' : 'Preferred starting option'}: ${notice.label}`;
  const feedback = notice.decision.feedback === '' ? '' : `\nFeedback: ${notice.decision.feedback}`;
  return `Review: ${notice.recipient.origin}${reviewPath(notice.key, notice.round)}${selected}${feedback}`;
}

function messageId(value: unknown): string | undefined {
  const message = isRecord(value) ? value['message'] : undefined;
  return isRecord(message) && typeof message['id'] === 'string' ? message['id'] : undefined;
}

type Receipt = { state: 'accepted'; message: string } | { state: 'rejected'; code: string }
  | { state: 'pending' | 'absent' | 'unconfirmed' };

async function lookupNotice(id: string): Promise<Receipt> {
  const reply = await hostOrca(['request-show', '--request', id, '--json', '--full']);
  const result = decoded(reply.stdout)?.['result'];
  if (!reply.ok || !isRecord(result) || result['requestId'] !== id) return { state: 'unconfirmed' };
  if (result['state'] === 'absent') return { state: 'absent' };
  if (result['method'] !== 'orchestration.send') return { state: 'unconfirmed' };
  if (result['state'] === 'pending') return { state: 'pending' };
  if (result['state'] !== 'completed') return { state: 'unconfirmed' };
  const receipt = result['receipt'];
  const lifecycle = isRecord(receipt) ? receipt['lifecycle'] : undefined;
  if (isRecord(lifecycle) && lifecycle['action'] === 'rejected') {
    return { state: 'rejected', code: errorCode(lifecycle['code'], 'orca_rejected_notice') };
  }
  const message = messageId(receipt);
  return message === undefined ? { state: 'unconfirmed' } : { state: 'accepted', message };
}

function errorCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z_]{1,80}$/u.test(value) ? value : fallback;
}

async function sendNotice(notice: ReviewNotice): Promise<NoticeOutcome> {
  const { dispatch, sender } = notice.recipient;
  markNoticeSending(notice);
  // Question mail wakes an active worker without the relaunch or lifecycle authority of other mail types.
  const reply = await hostOrca([
    'send', '--from', sender, '--to', `dispatch:${dispatch}`, '--type', notice.mailType,
    '--subject', notice.decision.kind === 'approved' ? 'Gallery review approved' : 'Gallery changes requested',
    '--body-file', '-', '--retry-request', notice.round, '--json', '--full',
  ], noticeBody(notice));
  const response = decoded(reply.stdout);
  const message = messageId(response?.['result']);
  if (reply.ok && message !== undefined) return { kind: 'delivered', message };

  const error = response?.['error'] ?? decoded(reply.stderr)?.['error'];
  const raw = isRecord(error) ? error['code'] : /^(?:error: )?([a-z_]+):/mu.exec(reply.stderr)?.[1];
  const code = errorCode(raw, 'orca_unavailable');
  const detail = isRecord(error) ? error['data'] : undefined;
  if (!notice.mayHaveSent && isRecord(detail) && detail['requestSent'] === false) return { kind: 'retry', code, unsent: true };
  return { kind: 'retry', code };
}

async function deliver(notice: ReviewNotice): Promise<NoticeOutcome> {
  if (notice.mayHaveSent) {
    const receipt = await lookupNotice(notice.round);
    if (receipt.state === 'accepted') return { kind: 'delivered', message: receipt.message };
    if (receipt.state === 'rejected') return { kind: 'undeliverable', code: receipt.code };
    if (notice.expired) return { kind: 'unknown', code: 'acceptance_unconfirmed' };
    if (receipt.state !== 'pending') return { kind: 'retry', code: 'acceptance_unconfirmed' };
  } else if (notice.expired) {
    return { kind: 'undeliverable', code: 'delivery_window_expired' };
  }

  const worker = await dispatchState(notice.recipient.dispatch);
  if (worker === 'active') return sendNotice(notice);
  if (worker === 'inactive' && !notice.mayHaveSent) return { kind: 'undeliverable', code: 'dispatch_inactive' };
  return { kind: 'retry', code: notice.mayHaveSent ? 'acceptance_unconfirmed' : 'orca_unavailable' };
}

export function startDelivery(): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function tick(): Promise<void> {
    try {
      const notice = claimNotice(Date.now());
      if (notice !== undefined) {
        const outcome = await deliver(notice);
        recordNotice(notice, outcome);
        if (outcome.kind !== 'delivered') {
          process.stderr.write(`media-gallery: review notice ${notice.round}, attempt ${notice.attempts}: ${outcome.code}\n`);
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
