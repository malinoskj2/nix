import { redact } from "./redact.ts";
import { applyPatch, isRecord, parseSse, StreamFormatError } from "./stream.ts";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type ErrorKind =
  | "challenge"
  | "blocked"
  | "rate_limited"
  | "quota"
  | "changed"
  | "answer_error"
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

export class AnswersError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | null;

  constructor(kind: ErrorKind, message: string, status: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

export interface Quota {
  readonly queriesRemaining: number | null;
  readonly timeUntilResetSeconds: number | null;
}

export interface AnswerStream {
  readonly state: Record<string, unknown>;
  readonly document: readonly unknown[];
  readonly quota: Quota | null;
  readonly events: Readonly<Record<string, number>>;
}

const origin = "https://www.reddit.com";
const answersOrigin = "https://answers.reddit.com";
export const userAgent =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const supportedFeatures = [
  "ra:source",
  "ra:inline_quote",
  "ra:block_quote",
  "ra:post_sources",
  "ra:post_source",
  "ra:subreddit_sources",
  "ra:subreddit_source",
];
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

function statusError(status: number, what: string): AnswersError {
  if (status === 401 || status === 403) return new AnswersError("blocked", `${what} was refused with HTTP ${status}`, status);
  if (status === 429) return new AnswersError("rate_limited", `${what} was rate limited (HTTP 429)`, status);
  return new AnswersError("changed", `${what} returned unexpected HTTP ${status}`, status);
}

function transportError(error: unknown, what: string): AnswersError {
  if (error instanceof AnswersError) return error;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new AnswersError("timeout", `${what} timed out`);
  }
  const cause = error instanceof Error && isRecord(error.cause) ? error.cause["code"] : undefined;
  return new AnswersError("network", `${what} failed${typeof cause === "string" ? ` (${cause})` : ""}`);
}

export class Session {
  readonly #fetch: Fetch;
  readonly #signal: AbortSignal;
  readonly #cookies = new Map<string, string>();
  readonly #seen = new Set<string>();
  #token: string | null = null;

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

  async #request(url: string, init: Request, what: string): Promise<Response> {
    return (await this.#follow(url, init, what)).response;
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
        throw new AnswersError("changed", `${what} redirected somewhere unexpected`);
      }
      target = next.href;
    }
    throw new AnswersError("changed", `${what} redirected too many times`);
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
      throw new AnswersError("challenge", "Reddit served a CAPTCHA instead of the page");
    }
    throw new AnswersError(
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
    if (target.origin !== origin) throw new AnswersError("changed", `${what} pointed outside reddit.com`);
    const page = await this.#page(target.href, what, form);
    if (!page.html.includes("<shreddit-") && (captcha.test(page.html) || solveChallenge(page.html, page.url) !== null)) {
      throw new AnswersError("challenge", `${what} was answered with another bot check`);
    }
    return page;
  }

  async token(): Promise<void> {
    const csrf = this.#cookies.get("csrf_token");
    if (csrf === undefined) throw new AnswersError("challenge", "no anonymous session to request a token for");
    const what = "Requesting an anonymous token";
    const response = await this.#request(
      `${origin}/svc/shreddit/token`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          cookie: this.#cookieHeader(),
          origin,
          referer: `${origin}/answers/`,
        },
        body: JSON.stringify({ csrf_token: csrf }),
      },
      what,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw statusError(response.status, what);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) throw new AnswersError("changed", `${what} returned something other than JSON`);
      throw transportError(error, what);
    }
    const token = isRecord(body) ? body["token"] : undefined;
    if (typeof token !== "string" || token === "") {
      throw new AnswersError("changed", `${what} returned no token`);
    }
    this.#remember(token);
    this.#token = token;
  }

  async ask(query: string, id: string, now: Date): Promise<AnswerStream> {
    if (this.#token === null) throw new AnswersError("challenge", "no anonymous token");
    const what = "Asking Reddit Answers";
    const response = await this.#request(
      `${answersOrigin}/v1/answers/${id}`,
      {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
          "x-reddit-app-name": "web3x",
          origin,
          referer: `${origin}/`,
        },
        body: JSON.stringify({
          format: "RTJSON",
          query,
          source: "ANSWERS",
          correlationId: `${id}__${now.toISOString()}`,
          supportedFeatures,
        }),
      },
      what,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw statusError(response.status, what);
    }
    if (!(response.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
      await response.body?.cancel();
      throw new AnswersError("changed", `${what} did not return an event stream`);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw transportError(error, what);
    }
    return readStream(text, (raw) => redact(raw, this.secrets()));
  }

  async threadCards(ids: readonly string[]): Promise<string> {
    const what = "Looking up cited threads";
    const path = encodeURIComponent(JSON.stringify(ids));
    const { html } = await this.#page(`${origin}/svc/shreddit/guides-recommended-posts/${path}?tl=en`, what);
    return html;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const maxServerText = 200;

function errorMessage(data: string, sanitize: (text: string) => string): string {
  const parsed = parseJson(data) ?? data;
  const message = isRecord(parsed) ? (parsed["message"] ?? parsed["error"] ?? parsed["reason"]) : parsed;
  const text = sanitize(typeof message === "string" ? message : JSON.stringify(message)).replaceAll(/\s+/gu, " ");
  return text.length > maxServerText ? `${text.slice(0, maxServerText)}…` : text;
}

function patched(state: unknown, data: string): unknown {
  try {
    return applyPatch(state, JSON.parse(data));
  } catch (error) {
    if (error instanceof StreamFormatError || error instanceof SyntaxError) {
      throw new AnswersError("changed", `Reddit Answers sent a patch this client cannot apply: ${error.message}`);
    }
    throw error;
  }
}

function readQuota(data: string): Quota | null {
  const value = parseJson(data);
  if (!isRecord(value)) return null;
  return {
    queriesRemaining: numberOrNull(value["queriesRemaining"]),
    timeUntilResetSeconds: numberOrNull(value["timeUntilResetSeconds"]),
  };
}

function incomplete(finished: boolean, quota: Quota | null, events: Record<string, number>): AnswersError {
  if (quota?.queriesRemaining === 0) return new AnswersError("quota", "Reddit Answers' anonymous query quota is used up");
  if (finished) return new AnswersError("changed", "Reddit Answers finished without an answer document");
  const seen = Object.keys(events).join(", ") || "none";
  return new AnswersError("changed", `Reddit Answers' stream ended before its success event (events seen: ${seen})`);
}

const ignorableEvents = new Set(["ping"]);

export function readStream(text: string, sanitize: (text: string) => string): AnswerStream {
  let state: unknown = {};
  let quota: Quota | null = null;
  let finished = false;
  const events: Record<string, number> = {};
  for (const { event, data } of parseSse(text)) {
    events[event] = (events[event] ?? 0) + 1;
    if (event === "patch") state = patched(state, data);
    else if (event === "userQuota") quota = readQuota(data) ?? quota;
    else if (event === "success") finished = true;
    else if (event === "error") {
      const message = errorMessage(data, sanitize);
      const kind = /quota|limit/iu.test(message) || quota?.queriesRemaining === 0 ? "quota" : "answer_error";
      throw new AnswersError(kind, `Reddit Answers reported an error: ${message}`);
    } else if (!ignorableEvents.has(event)) {
      throw new AnswersError("changed", `Reddit Answers sent an unknown ${JSON.stringify(sanitize(event).slice(0, 40))} event`);
    }
  }
  if (!isRecord(state)) throw new AnswersError("changed", "Reddit Answers' final state is not an object");
  const document = isRecord(state["richtext"]) ? state["richtext"]["document"] : undefined;
  if (!finished || !Array.isArray(document) || document.length === 0) throw incomplete(finished, quota, events);
  return { state, document, quota, events };
}
