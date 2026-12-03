import { setTimeout } from 'node:timers/promises';

interface Session {
  alive: () => boolean;
  close: () => Promise<void>;
}

export class BrowserStartError extends Error {
  constructor() {
    super('browser startup failed');
  }
}

export class BrowserSessions<T extends Session> {
  readonly #sessions = new Map<string, Promise<T>>();
  readonly #startupFailed: (bot: string, attempt: number) => void;
  #stopping = false;

  constructor(startupFailed: (bot: string, attempt: number) => void) {
    this.#startupFailed = startupFailed;
  }

  get stopping(): boolean {
    return this.#stopping;
  }

  async get(bot: string, start: () => Promise<T>): Promise<T> {
    if (this.#stopping) throw new BrowserStartError();
    const existing = this.#sessions.get(bot);
    const pending = existing
      ? existing.then(async session => {
        if (session.alive()) return session;
        await session.close();
        return this.#launch(bot, start);
      })
      : this.#launch(bot, start);
    this.#sessions.set(bot, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.#sessions.get(bot) === pending) this.#sessions.delete(bot);
      throw error;
    }
  }

  async #launch(bot: string, start: () => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= 2 && !this.#stopping; attempt++) {
      try {
        return await start();
      } catch {
        this.#startupFailed(bot, attempt);
      }
    }
    throw new BrowserStartError();
  }

  async stop(timeout = 35_000): Promise<boolean> {
    this.#stopping = true;
    const timer = new AbortController();
    const closing = [...this.#sessions.values()].map(startup =>
      startup.then(session => session.close(), () => undefined));
    const closed = Promise.allSettled(closing).then(results =>
      results.every(result => result.status === 'fulfilled'));
    try {
      return await Promise.race([closed, setTimeout(timeout, false, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }
}
