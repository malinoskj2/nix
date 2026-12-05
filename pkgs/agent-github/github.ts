import { createHash, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { BotConfig } from "./config.ts";
import type { Permissions } from "./apps.ts";
import { int, isObject, object, objects, Refused, string } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";

const MAX_BODY = 16 * 1024 * 1024;
const TIMEOUT = 30_000;
const READ_TOKEN_TTL = 50 * 60_000;
const httpAgent = new HttpAgent({ keepAlive: true });
const httpsAgent = new HttpsAgent({ keepAlive: true });

export interface Pages {
  readonly items: JsonObject[];
  readonly complete: boolean;
}

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly etag?: string;
  readonly next?: string;
  readonly pollInterval?: number;
}

export interface RequestOptions {
  readonly auth: string;
  readonly body?: unknown;
  readonly etag?: string;
  readonly accept?: string;
  readonly allow?: readonly number[];
}

export class HttpError extends Refused {
  readonly status: number;
  readonly detail: string;

  constructor(method: string, path: string, status: number, detail: string) {
    super(`GitHub answered ${status} for ${method} ${path.split("?")[0]}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.detail = detail;
  }
}

async function exchange(url: URL, method: string, headers: Record<string, string>, data: Buffer | undefined): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const options = { method, headers, signal: AbortSignal.timeout(TIMEOUT) };
    const request = url.protocol === "https:"
      ? httpsRequest(url, { ...options, agent: httpsAgent }, resolve)
      : httpRequest(url, { ...options, agent: httpAgent }, resolve);
    request.once("error", reject);
    request.end(data);
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_BODY) throw new Refused("GitHub's response is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

// GitHub answers errors from its edge in HTML, so a body that isn't JSON is kept as text.
function parseBody(text: string): unknown {
  if (text === "") return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return text;
    throw error;
  }
}

function replyOf(response: IncomingMessage, status: number, body: unknown): Reply {
  const etag = response.headers.etag;
  const next = nextLink(typeof response.headers["link"] === "string" ? response.headers["link"] : undefined);
  const poll = Number(response.headers["x-poll-interval"]);
  return {
    status,
    body,
    ...(etag === undefined ? {} : { etag }),
    ...(next === undefined ? {} : { next }),
    ...(Number.isFinite(poll) && poll > 0 ? { pollInterval: poll } : {}),
  };
}

function nextLink(link: string | undefined): string | undefined {
  for (const part of (link ?? "").split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

export function fingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class GitHub {
  readonly api: string;
  private readonly readTokens = new Map<string, { token: string; expires: number }>();

  private readonly log: Log;

  constructor(api: string, log: Log = () => undefined) {
    this.api = api.replace(/\/+$/, "");
    this.log = log;
  }

  async request(method: string, path: string, options: RequestOptions): Promise<Reply> {
    const url = new URL(path.startsWith("http") ? path : `${this.api}${path}`);
    if (url.origin !== new URL(this.api).origin) throw new Refused("GitHub pointed at another host");
    const data = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const headers: Record<string, string> = {
      Accept: options.accept ?? "application/vnd.github+json",
      ...(options.auth === "" ? {} : { Authorization: options.auth }),
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-broker-github",
      ...(options.etag === undefined ? {} : { "If-None-Match": options.etag }),
      ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(data.byteLength) }),
    };
    let response: IncomingMessage;
    let text: string;
    try {
      response = await exchange(url, method, headers, data);
      text = await readBody(response);
    } catch (error) {
      if (error instanceof Refused) throw error;
      throw new Refused("GitHub is unreachable", { cause: error });
    }
    const status = response.statusCode ?? 0;
    const body = parseBody(text);
    const ok = (status >= 200 && status < 300) || status === 304 || (options.allow ?? []).includes(status);
    if (!ok) throw new HttpError(method, url.pathname, status, isObject(body) ? string(body["message"]).slice(0, 200) : "");
    return replyOf(response, status, body);
  }

  async graphql(token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { body } = await this.request("POST", "/graphql", { auth: `token ${token}`, body: { query, variables } });
    if (!isObject(body)) throw new Refused("GitHub's GraphQL reply isn't an object");
    const errors = body["errors"];
    if (Array.isArray(errors) && errors.length > 0) {
      const first: unknown = errors[0];
      throw new Refused(`GitHub's GraphQL refused: ${isObject(first) ? string(first["message"]).slice(0, 200) : "error"}`);
    }
    return isObject(body["data"]) ? body["data"] : {};
  }

  private async jwt(bot: BotConfig): Promise<string> {
    if (bot.appId === undefined || bot.installationId === undefined) {
      throw new Refused(
        `${bot.bot}'s GitHub App isn't set up yet: the owner creates ${bot.slug} with agent-github-setup and sets `
        + `agentBroker.github.bots.${bot.bot}.appId and installationId (docs/agent-github-setup.md)`,
      );
    }
    let key: Buffer;
    try {
      if (bot.keyFile === undefined) throw new Error("no key file");
      key = await readFile(bot.keyFile);
    } catch (error) {
      throw new Refused(`${bot.bot}'s App key isn't deployed: the owner adds github-app-${bot.bot}-key with \`secret add\``, { cause: error });
    }
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: String(bot.appId) })}`;
    try {
      return `${payload}.${sign("sha256", Buffer.from(payload), key).toString("base64url")}`;
    } catch (error) {
      throw new Refused(`could not sign with ${bot.bot}'s App key`, { cause: error });
    }
  }

  async mint(bot: BotConfig, repo: string, permissions: Permissions): Promise<{ token: string; expires: string }> {
    const name = repo.split("/")[1] ?? "";
    let reply: Reply;
    try {
      reply = await this.request("POST", `/app/installations/${bot.installationId ?? 0}/access_tokens`, {
        auth: `Bearer ${await this.jwt(bot)}`,
        body: { repositories: [name], permissions },
      });
    } catch (error) {
      if (error instanceof HttpError && (error.status === 422 || error.status === 404)) {
        throw new Refused(`${bot.slug} isn't installed on ${repo} with those permissions; the owner adds it under the App's installation settings`);
      }
      throw error;
    }
    const body = isObject(reply.body) ? reply.body : {};
    const token = string(body["token"]);
    if (!token) throw new Refused("GitHub gave no installation token");
    return { token, expires: string(body["expires_at"]) };
  }

  // Only the broker's own read-only polling reuses tokens; every write mints and revokes its own.
  async cachedReadToken(bot: BotConfig, repo: string, permissions: Permissions): Promise<string> {
    if (Object.values(permissions).some((level) => level !== "read")) throw new Refused("only read tokens are cached");
    const key = `${bot.bot}\0${repo.toLowerCase()}\0${JSON.stringify(Object.entries(permissions).sort(([a], [b]) => a.localeCompare(b)))}`;
    const cached = this.readTokens.get(key);
    if (cached !== undefined && cached.expires > Date.now()) return cached.token;
    const { token } = await this.mint(bot, repo, permissions);
    this.readTokens.set(key, { token, expires: Date.now() + READ_TOKEN_TTL });
    return token;
  }

  async withToken<T>(bot: BotConfig, repo: string, permissions: Permissions, use: (token: string) => Promise<T>): Promise<T> {
    const { token } = await this.mint(bot, repo, permissions);
    try {
      return await use(token);
    } finally {
      await this.revoke(token).catch((error: unknown) => {
        this.log({ event: "revoke-failed", error: error instanceof Error ? error.message.slice(0, 200) : "error" });
      });
    }
  }

  // A 401 means the token is already dead; anything else leaves it live, so the caller hears about it.
  async revoke(token: string): Promise<void> {
    await this.request("DELETE", "/installation/token", { auth: `token ${token}`, allow: [401] });
  }

  async revokeCached(): Promise<void> {
    const tokens = [...this.readTokens.values()].map((entry) => entry.token);
    this.readTokens.clear();
    for (const token of tokens) {
      await this.revoke(token).catch((error: unknown) => {
        this.log({ event: "revoke-failed", error: error instanceof Error ? error.message.slice(0, 200) : "error" });
      });
    }
  }

  async pages(token: string, path: string, options: { key?: string; maxPages: number }): Promise<Pages> {
    const items: JsonObject[] = [];
    let next: string | undefined = path;
    let total: number | undefined;
    for (let page = 0; next !== undefined && page < options.maxPages; page++) {
      const reply = await this.request("GET", next, { auth: `token ${token}` });
      const body = options.key === undefined ? reply.body : object(reply.body)[options.key];
      if (options.key !== undefined) total = int(object(reply.body)["total_count"]);
      items.push(...objects(body));
      next = reply.next;
    }
    return { items, complete: next === undefined && (total === undefined || items.length >= total) };
  }

  async call(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
    return (await this.request(method, path, { auth: `token ${token}`, ...(body === undefined ? {} : { body }) })).body;
  }
}
