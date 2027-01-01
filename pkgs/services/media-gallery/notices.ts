import { isRecord } from './manifest.ts';
import { ReviewError } from './review-error.ts';

export interface ReviewRecipient {
  dispatch: string;
  sender?: string;
  origin: string;
}

type NoticeMailType = 'question' | 'escalation';
export interface NoticeIdentity { requestId: string; ledger: string }
export type Delivery = { identity?: NoticeIdentity | undefined } & ({ state: 'pending'; attempts: number; next: number; mayHaveSent?: boolean; mailType?: NoticeMailType; error?: string }
  | { state: 'delivered'; attempts: number; message: string }
  | { state: 'undeliverable' | 'unknown'; attempts: number; error: string });

export const deliveryWindow = 24 * 60 * 60_000;
export const receiptLedger = /^[0-9a-f]{64}$/u;
export const scopedRequestId = /^[0-9a-f]{8}-6d67-f[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const dispatchId = /^ctx_[a-z0-9]+$/u;

export function recipientRecord(value: unknown): value is ReviewRecipient {
  return isRecord(value) && typeof value['dispatch'] === 'string' && dispatchId.test(value['dispatch'])
    && (value['sender'] === undefined || (typeof value['sender'] === 'string' && /^orca_session_id:[0-9a-f-]{36}$/u.test(value['sender'])))
    && typeof value['origin'] === 'string' && value['origin'].startsWith('https://');
}

export function deliveryRecord(value: unknown): value is Delivery {
  if (!isRecord(value) || typeof value['attempts'] !== 'number' || !Number.isSafeInteger(value['attempts'])) return false;
  const identity = value['identity'];
  if (identity !== undefined && (!isRecord(identity) || typeof identity['requestId'] !== 'string'
    || !scopedRequestId.test(identity['requestId']) || typeof identity['ledger'] !== 'string'
    || !receiptLedger.test(identity['ledger']))) return false;
  if (value['state'] === 'pending') {
    return typeof value['next'] === 'number' && Number.isFinite(value['next'])
      && (value['mayHaveSent'] === undefined || typeof value['mayHaveSent'] === 'boolean')
      && (value['mailType'] === undefined || value['mailType'] === 'question' || value['mailType'] === 'escalation')
      && (value['error'] === undefined || typeof value['error'] === 'string');
  }
  return (value['state'] === 'delivered' && typeof value['message'] === 'string')
    || ((value['state'] === 'undeliverable' || value['state'] === 'unknown') && typeof value['error'] === 'string');
}

export function pendingDelivery(raised: string): Delivery {
  return { state: 'pending', attempts: 0, next: Date.parse(raised) + deliveryWindow, mayHaveSent: false };
}

export interface NoticeEntry {
  id: string;
  recipient?: ReviewRecipient | undefined;
  delivery?: Delivery | undefined;
}

export interface NoticeFile {
  entries: NoticeEntry[];
  save: () => void;
  // When the notice became due (a decision or a sent feedback), or undefined while there is nothing to tell.
  raised: (entry: NoticeEntry) => string | undefined;
  message: (entry: NoticeEntry) => { subject: string; body: string };
}

export interface NoticeSource {
  readonly name: string;
  containers: () => Iterable<string>;
  open: (container: string) => NoticeFile | undefined;
}

export interface Notice {
  source: NoticeSource;
  container: string;
  round: string;
  attempts: number;
  mayHaveSent: boolean;
  expired: boolean;
  dispatch: string;
  identity?: NoticeIdentity | undefined;
  legacy: boolean;
  message: { subject: string; body: string };
}

export type NoticeOutcome = { kind: 'delivered'; message: string }
  | { kind: 'retry' | 'undeliverable' | 'unknown'; code: string };

type Pending = Extract<Delivery, { state: 'pending' }>;

interface Due { source: NoticeSource; container: string; file: NoticeFile; entry: NoticeEntry; delivery: Pending }

function* dueEntries(sources: readonly NoticeSource[], now: number): Generator<Due> {
  for (const source of sources) {
    for (const container of source.containers()) {
      const file = source.open(container);
      for (const entry of file?.entries ?? []) {
        const { delivery } = entry;
        if (file && delivery?.state === 'pending' && delivery.next <= now) yield { source, container, file, entry, delivery };
      }
    }
  }
}

function noticeFor({ source, container, file, entry, delivery }: Due, now: number): Notice | undefined {
  const { recipient } = entry;
  const raised = file.raised(entry);
  if (!recipient || raised === undefined) return undefined;
  return {
    source, container, round: entry.id, attempts: delivery.attempts, identity: delivery.identity,
    dispatch: recipient.dispatch, legacy: recipient.sender !== undefined,
    message: file.message(entry),
    mayHaveSent: delivery.mayHaveSent === true || delivery.attempts > 0,
    expired: now - Date.parse(raised) >= deliveryWindow,
  };
}

export function claimNotice(sources: readonly NoticeSource[], now: number): Notice | undefined {
  for (const due of dueEntries(sources, now)) {
    const notice = noticeFor(due, now);
    if (!notice) continue;
    const { delivery, entry, file } = due;
    const { mayHaveSent } = notice;
    const attempts = mayHaveSent ? delivery.attempts + 1 : delivery.attempts;
    const backoff = Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
    entry.delivery = { ...delivery, attempts, next: now + backoff, mayHaveSent };
    file.save();
    return { ...notice, attempts };
  }
  return undefined;
}

function updateNotice(notice: Notice, update: (delivery: Pending) => Delivery): void {
  const file = notice.source.open(notice.container);
  const entry = file?.entries.find(candidate => candidate.id === notice.round);
  if (!file || !entry || entry.delivery?.state !== 'pending' || entry.delivery.attempts !== notice.attempts) return;
  const updated = update(entry.delivery);
  if (updated === entry.delivery) return;
  entry.delivery = updated;
  file.save();
}

export function recordNotice(notice: Notice, outcome: NoticeOutcome): void {
  updateNotice(notice, delivery => {
    const { attempts, identity } = delivery;
    if (outcome.kind === 'delivered') return { state: 'delivered', attempts, identity, message: outcome.message };
    if (outcome.kind !== 'retry') return { state: outcome.kind, attempts, identity, error: outcome.code };
    return delivery.error === outcome.code ? delivery : { ...delivery, error: outcome.code };
  });
}

function workerEntry(source: NoticeSource, container: string, id: string, dispatch: string): { file: NoticeFile; entry: NoticeEntry } {
  const file = source.open(container);
  const entry = file?.entries.find(candidate => candidate.id === id);
  if (!file || !entry || entry.recipient?.dispatch !== dispatch) throw new ReviewError('The ticket does not cover this round.', 403);
  if (entry.recipient.sender !== undefined) throw new ReviewError('Historical notice is lookup-only. Use review-result.', 409);
  return { file, entry };
}

export interface NoticeRef { source: NoticeSource; container: string; id: string; dispatch: string }

export function workerNoticeState({ source, container, id, dispatch }: NoticeRef): Notice | { state: 'waiting' | 'closed' } {
  const { file, entry } = workerEntry(source, container, id, dispatch);
  const { delivery } = entry;
  if (file.raised(entry) === undefined) return { state: 'waiting' };
  if (delivery?.state !== 'pending') return { state: 'closed' };
  return noticeFor({ source, container, file, entry, delivery }, Date.now()) ?? { state: 'closed' };
}

export function candidateNoticeId({ source, container, id, dispatch }: NoticeRef): string {
  const { file, entry } = workerEntry(source, container, id, dispatch);
  const raised = file.raised(entry);
  if (raised === undefined) throw new ReviewError('This round is waiting for a decision.', 409);
  const deadline = Math.floor((Date.parse(raised) + deliveryWindow) / 1000).toString(16);
  return `${deadline}-6d67-f${id.slice(15)}`;
}

export function grantWorkerNotice(notice: Notice, identity: NoticeIdentity): object {
  const { file, entry } = workerEntry(notice.source, notice.container, notice.round, notice.dispatch);
  const { delivery } = entry;
  const raised = file.raised(entry);
  if (raised === undefined || delivery?.state !== 'pending') return { state: 'closed' };
  if (Date.now() - Date.parse(raised) >= deliveryWindow) return { state: 'pending' };
  if (delivery.identity === undefined) {
    // A previous-version attempt must only be looked up under its original ID.
    if (delivery.mayHaveSent === true || delivery.attempts > 0) return { state: 'pending' };
    entry.delivery = { ...delivery, identity, mayHaveSent: true, attempts: delivery.attempts + 1, next: Date.now() };
    file.save();
  } else if (delivery.identity.requestId !== identity.requestId || delivery.identity.ledger !== identity.ledger) {
    return { state: 'pending' };
  }
  return { state: 'send', ...identity, ...file.message(entry) };
}

export function publicDelivery(entry: NoticeEntry): { state: string; error?: string } {
  const { delivery, recipient } = entry;
  if (!delivery) return { state: recipient === undefined ? 'unregistered' : 'waiting' };
  if (delivery.state === 'pending') return { state: delivery.mayHaveSent === true || delivery.attempts > 0 ? 'sending' : 'waiting' };
  return delivery.state === 'delivered' ? { state: 'delivered' } : { state: delivery.state, error: delivery.error };
}
