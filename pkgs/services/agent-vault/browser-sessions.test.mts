import { deepEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserSessions, BrowserStartError } from './browser-sessions.mts';

interface TestSession {
  alive: () => boolean;
  close: () => Promise<void>;
}

function session(close: () => Promise<void>): TestSession {
  return { alive: () => true, close };
}

test('startup failure during stop leaves other contexts time to close', async () => {
  const failed: string[] = [];
  const sessions = new BrowserSessions<TestSession>(bot => failed.push(bot));
  const closing = Promise.withResolvers<undefined>();
  const startedClosing = Promise.withResolvers<undefined>();
  const startup = Promise.withResolvers<TestSession>();
  await sessions.get('kanna', async () => session(() => {
    startedClosing.resolve(undefined);
    return closing.promise;
  }));
  const pending = sessions.get('elma', () => startup.promise);

  const stopped = sessions.stop(1000);
  await startedClosing.promise;
  startup.reject(new Error('fixture browser startup failure'));
  await rejects(pending, BrowserStartError);
  deepEqual(failed, ['elma']);
  closing.resolve(undefined);
  equal(await stopped, true);
});

test('a browser that finishes starting during stop also closes', async () => {
  const sessions = new BrowserSessions<TestSession>(() => undefined);
  const startup = Promise.withResolvers<TestSession>();
  let closed = false;
  void sessions.get('kanna', () => startup.promise);
  const stopped = sessions.stop(1000);
  startup.resolve(session(async () => { closed = true; }));

  equal(await stopped, true);
  equal(closed, true);
});

test('stop reports failure after the deadline when a context never closes', async () => {
  const sessions = new BrowserSessions<TestSession>(() => undefined);
  const closing = Promise.withResolvers<undefined>();
  await sessions.get('kanna', async () => session(() => closing.promise));

  equal(await sessions.stop(10), false);
  closing.resolve(undefined);
});

test('two failed startup attempts leave the other bot open and allow a fresh request', async () => {
  const failures: string[] = [];
  const sessions = new BrowserSessions<TestSession>((bot, attempt) => failures.push(`${bot} ${attempt}`));
  let closed = false;
  const kanna = await sessions.get('kanna', async () => session(async () => { closed = true; }));

  await rejects(sessions.get('elma', async () => {
    throw new Error('fixture startup timeout');
  }), BrowserStartError);

  deepEqual(failures, ['elma 1', 'elma 2']);
  equal(closed, false);
  equal(await sessions.get('kanna', async () => session(async () => undefined)), kanna);
  const elma = session(async () => undefined);
  let attempts = 0;
  equal(await sessions.get('elma', async () => {
    if (++attempts === 1) throw new Error('fixture transient startup failure');
    return elma;
  }), elma);
  equal(attempts, 2);
  equal(await sessions.stop(1000), true);
});
