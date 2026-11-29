import { execFile } from 'node:child_process';
import { config, GalleryError } from './config.ts';
import { isRecord } from './manifest.ts';
import { claimNotice, dispatchId, recordNotice, ReviewError } from './reviews.ts';
import type { NoticeOutcome, ReviewNotice } from './reviews.ts';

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

export function messageId(value: unknown): string | undefined {
  const message = isRecord(value) ? value['message'] : undefined;
  return isRecord(message) && typeof message['id'] === 'string' ? message['id'] : undefined;
}

type Receipt = { state: 'accepted'; message: string } | { state: 'rejected'; code: string }
  | { state: 'pending' | 'absent' | 'unconfirmed' };

export async function lookupNotice(executable: string, id: string, environment: string[] = []): Promise<Receipt> {
  const reply = await callOrca(executable, ['request-show', '--request', id, '--json', '--full', ...environment]);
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

export function errorCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z_]{1,80}$/u.test(value) ? value : fallback;
}

async function reconcileLegacy(notice: ReviewNotice): Promise<NoticeOutcome> {
  if (!notice.mayHaveSent) return { kind: 'undeliverable', code: 'legacy_sender_unsupported' };
  const receipt = await lookupNotice(config.reviewOrca, notice.round, ['--environment', 'local']);
  if (receipt.state === 'accepted') return { kind: 'delivered', message: receipt.message };
  if (receipt.state === 'rejected') return { kind: 'undeliverable', code: receipt.code };
  return { kind: notice.expired ? 'unknown' : 'retry', code: 'acceptance_unconfirmed' };
}

export function startDelivery(): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function tick(): Promise<void> {
    try {
      const notice = claimNotice(Date.now());
      if (notice !== undefined) {
        const outcome = await reconcileLegacy(notice);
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
