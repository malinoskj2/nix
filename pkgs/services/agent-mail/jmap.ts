import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { array, display, isObject, object, objects, parseJson, Refused, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

const MAIL = "urn:ietf:params:jmap:mail";
const USING = ["urn:ietf:params:jmap:core", MAIL, "urn:ietf:params:jmap:submission"];
const SESSION_TTL = 600_000;

export type Call = readonly [method: string, args: JsonObject, tag: string];

export interface Replies {
  get: (tag: string) => JsonObject;
  extra: Call[];
}

interface Session {
  api: string;
  account: string;
  fetched: number;
}

export interface Roles {
  drafts: string;
  sent: string;
  trash?: string;
}

class HttpStatus extends Error {
  readonly status: number;
  readonly location: string | undefined;

  constructor(status: number, location: string | undefined) {
    super(`HTTP ${status}`);
    this.status = status;
    this.location = location;
  }
}

function redirectTo(error: HttpStatus, current: URL, hasBody: boolean): URL | undefined {
  const { status, location } = error;
  const allowed = [301, 302, 303].includes(status) || (!hasBody && [307, 308].includes(status));
  if (!allowed || location === undefined) return undefined;
  const next = new URL(location, current);
  return next.origin === current.origin ? next : undefined;
}

function unreachable(error: unknown): Refused {
  const detail = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "invalid JSON reply";
  return new Refused(`Fastmail is unreachable: ${detail}`);
}

async function httpJson(url: URL, token: string, body: string | undefined, timeout: number): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const http = url.protocol === "https:" ? httpsRequest : httpRequest;
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "agent-mail",
      ...(body !== undefined ? { "Content-Length": Buffer.byteLength(body) } : {}),
    };
    const request = http(url, { method: body === undefined ? "GET" : "POST", headers, agent: false }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.destroy();
        reject(new HttpStatus(status, response.headers.location));
        return;
      }
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const data = parseJson(Buffer.concat(chunks).toString("utf8"));
          if (!isObject(data)) throw new Error("expected a JSON object");
          resolve(data);
        } catch (error) {
          reject(error instanceof Error ? error : new Error("invalid JSON reply"));
        }
      });
    });
    request.on("error", reject);
    request.setTimeout(timeout, () => { request.destroy(new Error("timed out")); });
    request.end(body);
  });
}

export class Jmap {
  private readonly sessionUrl: string;
  private readonly tokenFile: string;
  private readonly timeout: number;
  private session: Session | undefined;
  private refreshing: Promise<Session> | undefined;
  private mailboxRoles: Promise<Roles> | undefined;

  constructor(sessionUrl: string, tokenFile: string, timeout = 30_000) {
    this.sessionUrl = sessionUrl;
    this.tokenFile = tokenFile;
    this.timeout = timeout;
  }

  private token(): string {
    let token: string;
    try {
      token = readFileSync(this.tokenFile, "utf8").trim();
    } catch {
      token = "";
    }
    if (!token) {
      throw new Refused(
        "the mail broker has no Fastmail token yet; the owner adds fastmail-token-agent with `secret add`",
      );
    }
    return token;
  }

  private async http(url: string, body?: JsonObject): Promise<JsonObject> {
    const token = this.token();
    let endpoint = new URL(url);
    let data = body === undefined ? undefined : JSON.stringify(body);
    for (let redirects = 0; ; redirects++) {
      try {
        return await httpJson(endpoint, token, data, this.timeout);
      } catch (error) {
        if (!(error instanceof HttpStatus)) throw unreachable(error);
        const next = redirects < 4 ? redirectTo(error, endpoint, data !== undefined) : undefined;
        if (next === undefined) throw new Refused(`Fastmail answered ${error.status}`);
        endpoint = next;
        data = undefined;
      }
    }
  }

  private async ensure(): Promise<Session> {
    if (this.session && Date.now() - this.session.fetched <= SESSION_TTL) return this.session;
    this.refreshing ??= this.http(this.sessionUrl).then((session) => {
      const account = string(object(session["primaryAccounts"])[MAIL]);
      const api = string(session["apiUrl"]);
      if (!account || !api) throw new Refused("Fastmail's JMAP session has no mail account");
      this.session = { api, account, fetched: Date.now() };
      this.mailboxRoles = undefined;
      return this.session;
    }).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async call(...calls: Call[]): Promise<Replies> {
    const { api, account } = await this.ensure();
    const methodCalls = calls.map(([method, args, tag]) => [method, { accountId: account, ...args }, tag]);
    const reply = await this.http(api, { using: USING, methodCalls });
    const expected = new Map(calls.map(([method, , tag]) => [tag, method]));
    const results = new Map<string, JsonObject>();
    const extra: Call[] = [];
    for (const item of array(reply["methodResponses"])) {
      const [method, args, tag] = array(item);
      if (typeof method !== "string" || !isObject(args) || typeof tag !== "string") {
        throw new Refused("Fastmail sent an invalid method response");
      }
      const wanted = expected.get(tag);
      if (wanted === undefined || results.has(tag)) {
        extra.push([method, args, tag]);
        continue;
      }
      if (method === "error") throw new Refused(`Fastmail refused a request: ${display(args["type"])}`);
      if (method !== wanted) throw new Refused(`Fastmail answered ${wanted} with ${method}`);
      results.set(tag, args);
    }
    const missing = [...expected].filter(([tag]) => !results.has(tag)).map(([, method]) => method);
    if (missing.length) throw new Refused(`Fastmail's reply is missing ${missing.join(", ")}`);
    return {
      get(tag) {
        const args = results.get(tag);
        if (!args) throw new Error(`unknown JMAP response tag ${tag}`);
        return args;
      },
      extra,
    };
  }

  async roles(): Promise<Roles> {
    await this.ensure();
    if (this.mailboxRoles) return this.mailboxRoles;
    const pending = this.call(["Mailbox/get", { properties: ["role"] }, "m"]).then((reply) => {
      const roles = new Map(objects(reply.get("m")["list"]).map((mailbox) => [
        string(mailbox["role"]), string(mailbox["id"]),
      ]));
      const drafts = roles.get("drafts");
      const sent = roles.get("sent");
      const trash = roles.get("trash");
      if (drafts === undefined || drafts === "") throw new Refused("the account has no drafts mailbox");
      if (sent === undefined || sent === "") throw new Refused("the account has no sent mailbox");
      return { drafts, sent, ...(trash !== undefined && trash !== "" ? { trash } : {}) };
    }).catch((error: unknown) => {
      if (this.mailboxRoles === pending) this.mailboxRoles = undefined;
      throw error;
    });
    this.mailboxRoles = pending;
    return pending;
  }
}
