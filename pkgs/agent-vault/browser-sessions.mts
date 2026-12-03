import { setTimeout } from 'node:timers/promises';

interface Session {
  context: { close: () => Promise<void> };
}

export class BrowserSessions<T extends Session> {
  readonly #sessions = new Map<string, Promise<T>>();
  readonly #startupFailed: (restart: boolean) => void;
  #stopping = false;

  constructor(startupFailed: (restart: boolean) => void) {
    this.#startupFailed = startupFailed;
  }

  get stopping(): boolean {
    return this.#stopping;
  }

  get(bot: string, start: () => Promise<T>): Promise<T> {
    const existing = this.#sessions.get(bot);
    if (existing) return existing;

    const startup = start();
    this.#sessions.set(bot, startup);
    void startup.catch(() => this.#startupFailed(!this.#stopping));
    return startup;
  }

  async stop(timeout = 35_000): Promise<boolean> {
    this.#stopping = true;
    const timer = new AbortController();
    const closing = [...this.#sessions.values()].map(startup =>
      startup.then(session => session.context.close(), () => undefined));
    const closed = Promise.allSettled(closing).then(results =>
      results.every(result => result.status === 'fulfilled'));
    try {
      return await Promise.race([closed, setTimeout(timeout, false, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }
}
