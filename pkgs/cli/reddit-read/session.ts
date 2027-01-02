import { isRecord } from "./record.ts";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type ErrorKind =
  | "challenge"
  | "blocked"
  | "rate_limited"
  | "changed"
  | "network"
  | "timeout";

export interface Page {
  readonly url: string;
  readonly html: string;
}

interface Request {
  readonly method?: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export class SessionError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | null;

  constructor(kind: ErrorKind, message: string, status: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const origin = "https://www.reddit.com";
const userAgent =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const captcha = /g-recaptcha|prove your humanity/iu;
const maxRedirects = 3;
const challengeSolution = /\(\s*async\s+e\s*=>\s*e\s*\+\s*e\s*\)\s*\(\s*"([0-9a-f]{8,128})"\s*\)/u;

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, "u").exec(tag);
  return match?.[1] ?? null;
}

export function solveChallenge(html: string, page: string): URL | null {
  const solution = challengeSolution.exec(html)?.[1];
  const form = /<form\b[^>]*>/u.exec(html)?.[0];
  if (solution === undefined || form === undefined) return null;
  if ((attribute(form, "method") ?? "GET").toUpperCase() !== "GET") return null;
  const url = new URL(attribute(form, "action") ?? page, page);
  if (url.origin !== origin) return null;
  const params = new URLSearchParams(new URL(page).search);
  for (const [input] of html.matchAll(/<input\b[^>]*>/gu)) {
    const name = attribute(input, "name");
    if (name !== null && name !== "solution") params.set(name, attribute(input, "value") ?? "");
  }
  params.set("solution", solution + solution);
  url.search = params.toString();
  return url;
}

function statusError(status: number, what: string): SessionError {
  if (status === 401 || status === 403) return new SessionError("blocked", `${what} was refused with HTTP ${status}`, status);
  if (status === 429) return new SessionError("rate_limited", `${what} was rate limited (HTTP 429)`, status);
  return new SessionError("changed", `${what} returned unexpected HTTP ${status}`, status);
}

function transportError(error: unknown, what: string): SessionError {
  if (error instanceof SessionError) return error;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new SessionError("timeout", `${what} timed out`);
  }
  const cause = error instanceof Error && isRecord(error.cause) ? error.cause["code"] : undefined;
  return new SessionError("network", `${what} failed${typeof cause === "string" ? ` (${cause})` : ""}`);
}

export class Session {
  readonly #fetch: Fetch;
  readonly #signal: AbortSignal;
  readonly #cookies = new Map<string, string>();
  readonly #seen = new Set<string>();

  constructor(fetchImpl: Fetch, signal: AbortSignal) {
    this.#fetch = fetchImpl;
    this.#signal = signal;
  }

  secrets(): string[] {
    return [...this.#seen].filter((value) => value.length >= 6);
  }

  #remember(value: string): void {
    const trimmed = value.trim();
    if (trimmed === "") return;
    this.#seen.add(trimmed);
    try {
      const decoded = decodeURIComponent(trimmed);
      if (decoded !== trimmed) this.#seen.add(decoded);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }

  #cookieHeader(): string {
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  #store(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0] ?? "";
      const equals = pair.indexOf("=");
      if (equals <= 0) continue;
      const name = pair.slice(0, equals).trim();
      const value = pair.slice(equals + 1).trim();
      this.#remember(value);
      if (value === "" || /max-age=0\b/iu.test(header)) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
  }

  async #follow(url: string, init: Request, what: string): Promise<{ response: Response; url: string }> {
    let target = url;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      let response: Response;
      try {
        response = await this.#fetch(target, {
          method: init.method ?? "GET",
          body: init.body ?? null,
          redirect: "manual",
          signal: this.#signal,
          headers: { "user-agent": userAgent, ...init.headers },
        });
      } catch (error) {
        throw transportError(error, what);
      }
      if (new URL(target).origin === origin) this.#store(response);
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || location === null) return { response, url: target };
      await response.body?.cancel();
      const next = new URL(location, target);
      if (next.origin !== origin || (init.method ?? "GET") !== "GET") {
        throw new SessionError("changed", `${what} redirected somewhere unexpected`);
      }
      target = next.href;
    }
    throw new SessionError("changed", `${what} redirected too many times`);
  }

  async #page(target: string, what: string, form?: URLSearchParams): Promise<Page> {
    const headers = { accept: "text/html", cookie: this.#cookieHeader() };
    const init: Request =
      form === undefined
        ? { headers }
        : {
            method: "POST",
            headers: {
              ...headers,
              "content-type": "application/x-www-form-urlencoded",
              origin,
              referer: `${origin}/`,
            },
            body: form.toString(),
          };
    const { response, url } = await this.#follow(target, init, what);
    if (!response.ok) {
      await response.body?.cancel();
      throw statusError(response.status, what);
    }
    try {
      return { url, html: await response.text() };
    } catch (error) {
      throw transportError(error, what);
    }
  }

  async bootstrap(): Promise<void> {
    const page = `${origin}/answers/`;
    let { html } = await this.#page(page, "Loading reddit.com/answers");
    const solved = solveChallenge(html, page);
    if (solved !== null) ({ html } = await this.#page(solved.href, "Answering Reddit's JS challenge"));
    if (this.#cookies.has("csrf_token")) return;
    if (captcha.test(html)) {
      throw new SessionError("challenge", "Reddit served a CAPTCHA instead of the page");
    }
    throw new SessionError(
      "challenge",
      solved === null
        ? "Reddit's anonymous session bootstrap changed (no JS challenge or csrf_token cookie)"
        : "Reddit did not accept the JS challenge solution",
    );
  }

  async page(path: string, what: string): Promise<Page> {
    return this.#content(path, what);
  }

  async partial(path: string, cursor: string, what: string): Promise<Page> {
    return this.#content(path, what, new URLSearchParams({ cursor, csrf_token: this.#cookies.get("csrf_token") ?? "" }));
  }

  async #content(path: string, what: string, form?: URLSearchParams): Promise<Page> {
    const target = new URL(path, origin);
    if (target.origin !== origin) throw new SessionError("changed", `${what} pointed outside reddit.com`);
    const page = await this.#page(target.href, what, form);
    if (!page.html.includes("<shreddit-") && (captcha.test(page.html) || solveChallenge(page.html, page.url) !== null)) {
      throw new SessionError("challenge", `${what} was answered with another bot check`);
    }
    return page;
  }
}
