import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserSessions } from './browser-sessions.mts';

interface TestSession {
  context: { close: () => Promise<void> };
}

test('startup failure during stop leaves other contexts time to close', async () => {
  const restart: boolean[] = [];
  const sessions = new BrowserSessions<TestSession>(requested => restart.push(requested));
  const closing = Promise.withResolvers<void>();
  const startedClosing = Promise.withResolvers<void>();
  const startup = Promise.withResolvers<TestSession>();
  await sessions.get('kanna', async () => ({
    context: { close: () => { startedClosing.resolve(); return closing.promise; } },
  }));
  const pending = sessions.get('elma', () => startup.promise);

  const stopped = sessions.stop(1000);
  await startedClosing.promise;
  startup.reject(new Error('fixture browser startup failure'));
  await pending.catch(() => undefined);
  deepEqual(restart, [false]);
  closing.resolve();
  equal(await stopped, true);
});

test('a browser that finishes starting during stop also closes', async () => {
  const sessions = new BrowserSessions<TestSession>(() => undefined);
  const startup = Promise.withResolvers<TestSession>();
  let closed = false;
  void sessions.get('kanna', () => startup.promise);
  const stopped = sessions.stop(1000);
  startup.resolve({ context: { close: async () => { closed = true; } } });

  equal(await stopped, true);
  equal(closed, true);
});

test('stop reports failure after the deadline when a context never closes', async () => {
  const sessions = new BrowserSessions<TestSession>(() => undefined);
  const closing = Promise.withResolvers<void>();
  await sessions.get('kanna', async () => ({ context: { close: () => closing.promise } }));

  equal(await sessions.stop(10), false);
  closing.resolve();
});
