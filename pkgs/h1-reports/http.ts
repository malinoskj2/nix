const USER_AGENT = "h1-reports/0.1 (+public disclosed report exporter)";

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function backoffDelay(attempt: number, opts?: RetryOptions): number {
  const base = opts?.baseDelayMs ?? 1000;
  const max = opts?.maxDelayMs ?? 60_000;
  return Math.min(max, base * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2);
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs)) return secs * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

export async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<T> {
  const attempts = opts.attempts ?? 6;
  const timeout = opts.timeoutMs ?? 30_000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let delay = backoffDelay(attempt, opts);
    try {
      const res = await fetch(url, {
        ...init,
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(timeout),
      });
      if (res.ok) return (await res.json()) as T;
      const err = new HttpError(res.status, `HTTP ${res.status} for ${url}`);
      if (!retryable(res.status)) throw err;
      lastErr = err;
      const ra = retryAfterMs(res.headers.get("retry-after"));
      if (ra !== null) delay = Math.min(Math.max(delay, ra), 5 * 60_000);
      await res.body?.cancel();
    } catch (e) {
      if (e instanceof HttpError && !retryable(e.status)) throw e;
      lastErr = e;
    }
    if (attempt < attempts) {
      opts.log?.(`retrying ${url} in ${Math.round(delay)}ms (attempt ${attempt}/${attempts}): ${String((lastErr as Error)?.message ?? lastErr)}`);
      await sleep(delay);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}
