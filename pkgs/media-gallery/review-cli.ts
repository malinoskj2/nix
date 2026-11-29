import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';
import { isRecord } from './manifest.ts';
import { hub } from './publishing.ts';
import { reviewerKey } from './review-access.ts';
import { enableWorkerProxy, uploadReview } from './review-upload.ts';
import { ReviewError, reviewKey, reviewPath } from './reviews.ts';

const dispatchId = /^ctx_[a-z0-9]+$/u;

async function orcaCommand(executable: string, args: string[], options: { timeout: number; input?: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, { timeout: options.timeout }, (error, stdout) => {
      if (error instanceof Error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.input);
  });
}

function receipt(value: string) {
  const [repo, change, round, extra] = value.split('/');
  if (round === undefined || extra !== undefined) throw new ReviewError('Expected a receipt in repo/change/round form.');
  return { key: reviewKey(repo, change), round };
}

async function result(base: string, value: string): Promise<Record<string, unknown>> {
  const { key, round } = receipt(value);
  const response = await fetch(`${base}/api/reviews/${key.repo}/${key.change}/${round}`, { signal: AbortSignal.timeout(10_000) });
  const entry: unknown = await response.json();
  if (!response.ok || !isRecord(entry)) throw new ReviewError('Review receipt is unavailable.');
  return entry;
}

async function baseUrl(): Promise<string> {
  const endpoint = await hub();
  if (!endpoint) throw new ReviewError('The media-gallery hub is unavailable.');
  return endpoint.url.replace(/\/+$/u, '');
}

async function discoverWorker(): Promise<string | undefined> {
  if (config.orca === undefined || (config.orcaSession === undefined && config.orcaTerminal === undefined)) return undefined;
  const stdout = await orcaCommand(config.orca, ['orchestration', 'check', '--peek', '--json', '--full'], { timeout: 10_000 });
  const reply: unknown = JSON.parse(stdout);
  const worker = isRecord(reply) ? reply['result'] : undefined;
  const id = isRecord(worker) ? worker['dispatchId'] : undefined;
  return typeof id === 'string' && dispatchId.test(id) ? id : undefined;
}

async function watchWorker(value: string, dispatch: string, reference: string): Promise<void> {
  const code = process.argv[1];
  if (code === undefined) throw new ReviewError('Could not locate the media-gallery program.');
  await new Promise<void>((ready, reject) => {
    const watcher = spawn(process.execPath, [...process.execArgv, code, '_review-notify', value, dispatch, reference],
      { detached: true, stdio: 'ignore' });
    watcher.once('error', reject);
    watcher.once('spawn', () => {
      watcher.unref();
      ready();
    });
  });
}

export async function submitCommand(path: string | undefined): Promise<void> {
  const base = await baseUrl();
  enableWorkerProxy();
  const input = path === undefined || path === '-' ? await stdin() : await readFile(path);
  const value = await uploadReview(base, input);
  const { key, round } = receipt(value);
  const reference = `${base}${reviewPath(key, round)}`;
  process.stdout.write(`Review: ${reference}\nReceipt: ${value}\n`);
  try {
    const dispatch = await discoverWorker();
    if (dispatch !== undefined) {
      await watchWorker(value, dispatch, reference);
      process.stdout.write('Orca will notify this worker when the round is reviewed.\n');
    }
  } catch {
    process.stderr.write(`Could not start Orca notifications. Read the decision with media-gallery review-result ${value}.\n`);
  }
}

async function stdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new ReviewError('Cannot read the submission.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function printReviewAccess(): Promise<void> {
  process.stdout.write(`${await baseUrl()}/reviews/#key=${reviewerKey()}\n`);
}

export async function printReviewResult(value: string): Promise<void> {
  enableWorkerProxy();
  const entry = await result(await baseUrl(), value);
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

export async function notifyReview(value: string, dispatch: string, reference: string): Promise<void> {
  const orca = config.orca;
  const from = config.orcaSession === undefined ? config.orcaTerminal : `orca_session_id:${config.orcaSession}`;
  if (orca === undefined || from === undefined || !dispatchId.test(dispatch)) return;
  enableWorkerProxy();
  const base = new URL(reference).origin;
  const entry = await waitForDecision(base, value);
  const decision = entry['decision'];
  if (!isRecord(decision)) throw new ReviewError('The hub returned an invalid decision.');
  const approved = decision['kind'] === 'approved';
  const label = entry['label'];
  const selection = typeof label === 'string' ? `\n${approved ? 'Approved option' : 'Preferred starting option'}: ${label}` : '';
  const comment = decision['feedback'];
  const feedback = typeof comment === 'string' && comment !== '' ? `\nFeedback: ${comment}` : '';
  const body = `Review: ${reference}${selection}${feedback}`;
  await orcaCommand(orca, [
    'orchestration', 'send', '--from', from, '--to', `dispatch:${dispatch}`,
    '--type', 'status', '--subject', approved ? 'Gallery review approved' : 'Gallery changes requested',
    '--body-file', '-',
  ], { timeout: 30_000, input: body });
}

async function waitForDecision(base: string, value: string): Promise<Record<string, unknown>> {
  for (;;) {
    try {
      const entry = await result(base, value);
      if (entry['decision'] !== null) return entry;
    } catch {
      // The gallery may restart while an agent is waiting for a decision.
    }
    await delay(2000);
  }
}
