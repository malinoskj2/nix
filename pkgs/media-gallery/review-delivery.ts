import { execFile } from 'node:child_process';
import { config, GalleryError } from './config.ts';
import { isRecord } from './manifest.ts';
import { claimNotice, dispatchId, recordNotice, reviewPath } from './reviews.ts';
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

const terminalRefusals = new Set(['dispatch_inactive', 'dispatch_not_found', 'terminal_gone', 'worker_not_live',
  'orchestration_caller_not_live', 'capability_unsupported', 'orchestration_contract_unsupported',
  'orchestration_request_conflict', 'mutation_request_conflict']);

function noticeBody(notice: ReviewNotice): string {
  const approved = notice.decision.kind === 'approved';
  const selected = notice.label === undefined ? '' : `\n${approved ? 'Approved option' : 'Preferred starting option'}: ${notice.label}`;
  const feedback = notice.decision.feedback === '' ? '' : `\nFeedback: ${notice.decision.feedback}`;
  return `Review: ${notice.recipient.origin}${reviewPath(notice.key, notice.round)}${selected}${feedback}`;
}

async function deliver(notice: ReviewNotice): Promise<NoticeOutcome> {
  const { dispatch, sender } = notice.recipient;
  const worker = await dispatchState(dispatch);
  if (worker === 'inactive') return { kind: 'undeliverable', code: 'dispatch_inactive' };
  if (worker === 'unknown') return { kind: 'retry', code: 'orca_unavailable' };
  // Status mail can start a follow-up when a worker settles between the check and send.
  const reply = await hostOrca([
    'send', '--from', sender, '--to', `dispatch:${dispatch}`, '--type', 'escalation',
    '--subject', notice.decision.kind === 'approved' ? 'Gallery review approved' : 'Gallery changes requested',
    '--body-file', '-', '--retry-request', notice.round, '--json', '--full',
  ], noticeBody(notice));
  const response = decoded(reply.stdout);
  const result = response?.['result'];
  const message = isRecord(result) ? result['message'] : undefined;
  if (reply.ok && isRecord(message) && typeof message['id'] === 'string') return { kind: 'delivered', message: message['id'] };

  const error = response?.['error'] ?? decoded(reply.stderr)?.['error'];
  const raw = isRecord(error) ? error['code'] : /^(?:error: )?([a-z_]+):/mu.exec(reply.stderr)?.[1];
  const code = typeof raw === 'string' && /^[a-z_]{1,80}$/u.test(raw) ? raw : 'orca_unavailable';
  return { kind: terminalRefusals.has(code) ? 'undeliverable' : 'retry', code };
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
