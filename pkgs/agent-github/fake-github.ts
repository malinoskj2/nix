import { createHash, randomBytes, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { role } from "./apps.ts";
import { int, isObject, object, objects, string, strings } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export const OWNER = { __typename: "User", login: "malinoskj2", databaseId: 1001 };
export const OUTSIDER = { __typename: "User", login: "mallory", databaseId: 666 };
export const RENAMED_OWNER = { __typename: "User", login: "someone-else", databaseId: 1001 };
export const IMPOSTOR = { __typename: "User", login: "malinoskj2", databaseId: 4242 };

export interface FakeApp {
  readonly bot: string;
  readonly appId: number;
  readonly installationId: number;
  readonly botUserId: number;
  readonly publicKey: KeyObject;
  readonly permissions: Record<string, string>;
  readonly repos: readonly string[];
}

export function botActor(app: FakeApp): JsonObject {
  return { __typename: "Bot", login: role(app.bot)?.manifest.name ?? `${app.bot}-bot`, databaseId: app.botUserId };
}

export function restUser(actor: JsonObject): JsonObject {
  return { login: actor["login"], id: actor["databaseId"], type: actor["__typename"] };
}

interface Token {
  readonly app: FakeApp;
  readonly repositories: readonly string[];
  readonly permissions: Record<string, string>;
}

export interface Thread {
  readonly rest: JsonObject;
  readonly node: JsonObject;
  readonly reviews: JsonObject[];
  readonly reviewNodes: JsonObject[];
}

interface Entry {
  readonly repo: string;
  readonly number: number;
  readonly rest: JsonObject;
  readonly node: JsonObject;
}

interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

interface Context {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly body: JsonObject;
  readonly request: IncomingMessage;
  readonly token: Token | undefined;
}

interface RepoContext extends Context {
  readonly repo: string;
  readonly rest: string;
}

interface ConnectionArgs {
  readonly first?: number;
  readonly last?: number;
  readonly after?: string;
}

const LEVEL: Record<string, number> = { read: 1, write: 2 };
const CONNECTIONS = new Set(["userContentEdits", "timelineItems", "labels", "comments", "reviews"]);

function json(status: number, body: unknown = {}, headers: Record<string, string> = {}): Answer {
  return { status, body, headers };
}

const DENY = json(403, { message: "Resource not accessible by integration" });

function stringRecord(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(object(value)).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function connectionArgs(query: string, field: string, variables: JsonObject): ConnectionArgs {
  const args = new RegExp(`${field}\\(([^)]*)\\)`).exec(query)?.[1] ?? "";
  const first = /first:\s*(\d+)/.exec(args)?.[1];
  const last = /last:\s*(\d+)/.exec(args)?.[1];
  const after = /after:\s*\$(\w+)/.exec(args)?.[1];
  return {
    ...(first === undefined ? {} : { first: Number(first) }),
    ...(last === undefined ? {} : { last: Number(last) }),
    ...(after === undefined ? {} : { after: string(variables[after]) }),
  };
}

function connection(items: readonly JsonObject[], args: ConnectionArgs): JsonObject {
  let start = args.after === undefined || args.after === "" ? 0 : Number(args.after.replace(/^c:/, "")) + 1;
  let end = items.length;
  if (args.first !== undefined) end = Math.min(end, start + args.first);
  if (args.last !== undefined) start = Math.max(start, end - args.last);
  return {
    totalCount: items.length,
    pageInfo: { hasNextPage: end < items.length, hasPreviousPage: start > 0, endCursor: end > start ? `c:${end - 1}` : null },
    nodes: items.slice(start, end),
  };
}

export class FakeGitHub {
  readonly apps = new Map<number, FakeApp>();
  readonly tokens = new Map<string, Token>();
  readonly mints: { bot: string; repositories: readonly string[]; permissions: Record<string, string> }[] = [];
  readonly revoked: string[] = [];
  readonly requests: { method: string; path: string; status: number }[] = [];
  readonly writes: { method: string; path: string; body: JsonObject; bot: string }[] = [];
  readonly repos = new Map<string, { id: number; private?: boolean; default_branch: string }>();
  readonly threads = new Map<string, Thread>();
  readonly comments: Entry[] = [];
  readonly reviewComments: Entry[] = [];
  readonly branches = new Map<string, string>();
  readonly labels = new Map<string, Set<string>>();
  readonly checkRuns = new Map<string, JsonObject[]>();
  readonly conversions = new Map<string, JsonObject>();
  // GET /app's answer per App ID, and the slugs anyone can read at GET /apps/<slug> (public Apps).
  readonly appInfo = new Map<number, JsonObject>();
  readonly publicSlugs = new Set<string>();
  readonly users = new Map<string, JsonObject>();
  readonly pullPatches = new Map<string, JsonObject>();
  failGraphql = 0;
  failRevoke = 0;
  tokenLifetime = 3600_000;
  private nextId = 5000;
  private clock = Date.now() - 1800_000;
  private server: Server | undefined;
  url = "";

  addApp(app: FakeApp): void {
    this.apps.set(app.appId, app);
  }

  addRepo(repo: string, options: { private?: boolean; id?: number } = {}): void {
    this.repos.set(repo.toLowerCase(), { id: options.id ?? this.id(), private: options.private ?? true, default_branch: "main" });
  }

  id(): number {
    return this.nextId++;
  }

  // Timestamps one second apart keep REST `since` filtering and ordering deterministic.
  stamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString().replace(/\.\d+Z$/, "Z");
  }

  thread(repo: string, number: number | string): Thread | undefined {
    return this.threads.get(`${repo.toLowerCase()}#${number}`);
  }

  addThread(repo: string, options: {
    number: number; author: JsonObject; title?: string; body?: string; pull?: boolean; headSha?: string; fork?: boolean;
    labels?: string[]; timeline?: JsonObject[]; edits?: JsonObject[]; createdAt?: string; state?: string; merged?: boolean;
  }): Thread {
    const created = options.createdAt ?? this.stamp();
    const nodeId = `T_${repo}_${options.number}`;
    const repoId = this.repos.get(repo.toLowerCase())?.id;
    const pull = options.pull === true;
    const fork = options.fork === true;
    const rest: JsonObject = {
      number: options.number, node_id: nodeId, updated_at: this.stamp(), created_at: created, closed_at: null,
      state: (options.state ?? "OPEN").toLowerCase(), title: options.title ?? "title", body: options.body ?? "",
      user: restUser(options.author), html_url: `https://github.example/${repo}/issues/${options.number}`,
      labels: (options.labels ?? []).map((name) => ({ name })), state_reason: null,
      ...(pull ? { pull_request: {} } : {}),
    };
    const node: JsonObject = {
      __typename: pull ? "PullRequest" : "Issue", id: nodeId, number: options.number,
      title: options.title ?? "title", body: options.body ?? "", url: rest["html_url"], state: options.state ?? "OPEN",
      createdAt: created, author: options.author, editor: null,
      userContentEdits: { nodes: (options.edits ?? []).map((editor) => ({ editor })) },
      labels: { nodes: (options.labels ?? []).map((name) => ({ name })) },
      timelineItems: { nodes: options.timeline ?? [] },
      ...(pull ? {
        merged: options.merged ?? false, headRefName: `feature-${options.number}`, headRefOid: options.headSha ?? "a".repeat(40),
        isCrossRepository: fork, headRepository: { databaseId: fork ? 999_999 : repoId }, baseRepository: { databaseId: repoId },
      } : {}),
    };
    const thread: Thread = { rest, node, reviews: [], reviewNodes: [] };
    this.threads.set(`${repo.toLowerCase()}#${options.number}`, thread);
    return thread;
  }

  touch(repo: string, number: number): void {
    const thread = this.thread(repo, number);
    if (thread !== undefined) thread.rest["updated_at"] = this.stamp();
  }

  addComment(repo: string, number: number, comment: { author: JsonObject; body: string; edits?: JsonObject[]; viaApp?: number }): JsonObject {
    const id = this.id();
    const nodeId = `IC_${id}`;
    const at = this.stamp();
    const rest: JsonObject = {
      id, node_id: nodeId, body: comment.body, user: restUser(comment.author), created_at: at, updated_at: at,
      issue_url: `${this.url}/repos/${repo}/issues/${number}`, html_url: `https://github.example/${repo}/issues/${number}#c${id}`,
      ...(comment.viaApp === undefined ? {} : { performed_via_github_app: { id: comment.viaApp } }),
    };
    const node: JsonObject = {
      __typename: "IssueComment", id: nodeId, body: comment.body, url: rest["html_url"], createdAt: at, author: comment.author, editor: null,
      userContentEdits: { nodes: (comment.edits ?? []).map((editor) => ({ editor })) },
    };
    this.comments.push({ repo, number, rest, node });
    this.touch(repo, number);
    return rest;
  }

  addReview(repo: string, number: number, review: { author: JsonObject; state: string; commit: string; body?: string }): JsonObject {
    const thread = this.thread(repo, number);
    if (thread === undefined) throw new Error("no such pull request");
    const id = this.id();
    const at = this.stamp();
    const body = review.body ?? "";
    const rest: JsonObject = {
      id, node_id: `PRR_${id}`, user: restUser(review.author), state: review.state, commit_id: review.commit, submitted_at: at, body,
      html_url: `https://github.example/${repo}/pull/${number}#r${id}`,
    };
    thread.reviews.push(rest);
    thread.reviewNodes.push({
      __typename: "PullRequestReview", id: rest["node_id"], state: review.state, body, url: rest["html_url"], submittedAt: at,
      commit: { oid: review.commit }, author: review.author, editor: null, userContentEdits: { nodes: [] },
    });
    this.touch(repo, number);
    return rest;
  }

  addCheckRun(sha: string, run: JsonObject): void {
    const runs = this.checkRuns.get(sha) ?? [];
    runs.push({ id: this.id(), status: "completed", completed_at: this.stamp(), html_url: "https://github.example/run", ...run });
    this.checkRuns.set(sha, runs);
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        this.send(response, json(500, { message: error instanceof Error ? error.message : String(error) }));
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the fake has no TCP address");
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  }

  private send(response: ServerResponse, answer: Answer): void {
    response.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
    response.end(answer.status === 304 ? "" : JSON.stringify(answer.body ?? {}));
  }

  private token(request: IncomingMessage): Token | undefined {
    const match = /^token (\S+)$/.exec(request.headers.authorization ?? "");
    return match?.[1] === undefined ? undefined : this.tokens.get(match[1]);
  }

  private jwtApp(request: IncomingMessage): FakeApp | undefined {
    const jwt = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    const [header = "", claims = "", signature = ""] = jwt.split(".");
    let iss: unknown;
    try {
      iss = object(JSON.parse(Buffer.from(claims, "base64url").toString()))["iss"];
    } catch (error) {
      throw new Error("the JWT's claims aren't JSON", { cause: error });
    }
    const app = this.apps.get(Number(iss));
    if (app === undefined) return undefined;
    return verify("sha256", Buffer.from(`${header}.${claims}`), app.publicKey, Buffer.from(signature, "base64url")) ? app : undefined;
  }

  private allows(token: Token | undefined, repo: string, permission: string, level: "read" | "write"): boolean {
    if (token === undefined) return false;
    const name = repo.split("/")[1] ?? "";
    return token.repositories.includes(name) && (LEVEL[token.permissions[permission] ?? ""] ?? 0) >= (LEVEL[level] ?? 9);
  }

  private nodeById(id: string): JsonObject | undefined {
    for (const thread of this.threads.values()) {
      if (thread.node["id"] === id) return thread.node;
      const review = thread.reviewNodes.find((node) => node["id"] === id);
      if (review !== undefined) return review;
    }
    return [...this.comments, ...this.reviewComments].find((entry) => entry.node["id"] === id)?.node;
  }

  private render(value: JsonObject, query: string, variables: JsonObject): JsonObject {
    const out: JsonObject = {};
    for (const [key, field] of Object.entries(value)) {
      out[key] = CONNECTIONS.has(key) && isObject(field) && Array.isArray(field["nodes"])
        ? connection(objects(field["nodes"]).map((node) => this.render(node, query, variables)), connectionArgs(query, key, variables))
        : field;
    }
    return out;
  }

  private paged(context: Context, items: readonly unknown[]): { items: unknown[]; headers: Record<string, string> } {
    const perPage = Math.min(100, Number(context.url.searchParams.get("per_page") ?? "30"));
    const page = Number(context.url.searchParams.get("page") ?? "1");
    const slice = items.slice((page - 1) * perPage, page * perPage);
    if (page * perPage >= items.length) return { items: slice, headers: {} };
    const params = new URLSearchParams(context.url.searchParams);
    params.set("page", String(page + 1));
    return { items: slice, headers: { Link: `<${this.url}${context.path}?${params.toString()}>; rel="next"` } };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(request.url ?? "/", "http://fake");
    const context: Context = {
      method: request.method ?? "GET", path: url.pathname, url, request, token: this.token(request),
      body: raw === "" ? {} : object(JSON.parse(raw)),
    };
    const answer = this.appRoutes(context) ?? this.graphql(context) ?? this.repoRoutes(context) ?? json(404, { message: "not found" });
    this.requests.push({ method: context.method, path: context.path, status: answer.status });
    this.send(response, answer);
  }

  private appRoutes(context: Context): Answer | undefined {
    const { method, path } = context;
    const tokens = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (method === "POST" && tokens !== null) return this.mint(context, Number(tokens[1]));
    const installation = /^\/app\/installations\/(\d+)$/.exec(path);
    if (method === "GET" && installation !== null) return this.installation(context, Number(installation[1]));
    if (method === "DELETE" && path === "/installation/token") return this.revokeToken(context);
    const conversion = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (method === "POST" && conversion !== null) {
      const converted = this.conversions.get(conversion[1] ?? "");
      return converted === undefined ? json(404, { message: "bad code" }) : json(201, converted);
    }
    const user = /^\/users\/([^/]+)$/.exec(path);
    if (method === "GET" && user !== null) {
      const found = this.users.get(decodeURIComponent(user[1] ?? ""));
      return found === undefined ? json(404, { message: "no user" }) : json(200, found);
    }
    return this.appInfoRoute(context);
  }

  private appInfoRoute({ method, path, request }: Context): Answer | undefined {
    if (method !== "GET" || !/^\/(?:app|app\/installations|apps\/[^/]+)$/.test(path)) return undefined;
    if (path.startsWith("/apps/")) {
      return this.publicSlugs.has(path.slice("/apps/".length)) ? json(200, { slug: path.slice("/apps/".length) }) : json(404, { message: "Not Found" });
    }
    const app = this.jwtApp(request);
    if (app === undefined) return json(401, { message: "bad JWT" });
    if (path === "/app") return json(200, this.appInfo.get(app.appId) ?? { id: app.appId });
    const owner = object(this.appInfo.get(app.appId)?.["owner"]);
    return json(200, app.installationId > 0 ? [{ id: app.installationId, app_id: app.appId, account: owner }] : []);
  }

  private installation(context: Context, id: number): Answer {
    const app = this.jwtApp(context.request);
    if (app === undefined) return json(401, { message: "bad JWT" });
    return id === app.installationId ? json(200, { id: app.installationId, app_id: app.appId }) : json(404, { message: "Not Found" });
  }

  private revokeToken(context: Context): Answer {
    if (this.failRevoke > 0) {
      this.failRevoke--;
      return json(502, { message: "Bad Gateway" });
    }
    const token = /^token (\S+)$/.exec(context.request.headers.authorization ?? "")?.[1];
    if (token !== undefined) {
      this.revoked.push(createHash("sha256").update(token).digest("hex"));
      this.tokens.delete(token);
    }
    return json(204);
  }

  private mint(context: Context, installation: number): Answer {
    const app = this.jwtApp(context.request);
    if (app === undefined) return json(401, { message: "bad JWT" });
    if (installation !== app.installationId) return json(404, { message: "no installation" });
    const repositories = strings(context.body["repositories"]);
    const permissions = stringRecord(context.body["permissions"]);
    if (repositories.some((name) => !app.repos.some((repo) => repo.split("/")[1] === name))) return json(422, { message: "not installed" });
    for (const [permission, level] of Object.entries(permissions)) {
      if (permission !== "metadata" && (LEVEL[app.permissions[permission] ?? ""] ?? 0) < (LEVEL[level] ?? 9)) return json(422, { message: `no ${permission}` });
    }
    const token = `ghs_${randomBytes(18).toString("hex")}`;
    this.tokens.set(token, { app, repositories, permissions });
    this.mints.push({ bot: app.bot, repositories, permissions });
    return json(201, { token, expires_at: new Date(Date.now() + this.tokenLifetime).toISOString() });
  }

  private graphql(context: Context): Answer | undefined {
    if (context.method !== "POST" || context.path !== "/graphql") return undefined;
    if (context.token === undefined) return json(401, { message: "no token" });
    if (this.failGraphql > 0) {
      this.failGraphql--;
      return json(502, { message: "Bad Gateway" });
    }
    const query = string(context.body["query"]);
    const variables = object(context.body["variables"]);
    const render = (node: JsonObject | undefined) => node === undefined ? null : this.render(node, query, variables);
    if (Array.isArray(variables["ids"])) return json(200, { data: { nodes: strings(variables["ids"]).map((id) => render(this.nodeById(id))) } });
    if (typeof variables["id"] === "string") return json(200, { data: { node: render(this.nodeById(variables["id"])) } });
    const repo = `${string(variables["owner"])}/${string(variables["name"])}`;
    const number = int(variables["number"]) ?? 0;
    const thread = this.thread(repo, number);
    if (thread === undefined) return json(200, { data: { repository: { issueOrPullRequest: null } } });
    const comments = this.comments.filter((entry) => entry.repo === repo && entry.number === number).map((entry) => entry.node);
    return json(200, { data: { repository: { issueOrPullRequest: render({
      ...thread.node, comments: { nodes: comments },
      reviews: { nodes: thread.reviewNodes.map((review) => ({ ...review, comments: { nodes: [] } })) },
    }) } } });
  }

  private repoRoutes(context: Context): Answer | undefined {
    const match = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(context.path);
    if (match === null) return undefined;
    const repo = match[1] ?? "";
    const info = this.repos.get(repo.toLowerCase());
    if (info === undefined) return json(404, { message: "no repo" });
    const scoped: RepoContext = { ...context, repo, rest: match[2] ?? "" };
    if (context.method === "GET" && scoped.rest === "") {
      return this.read(scoped, "metadata") || context.token !== undefined ? json(200, { ...info, full_name: repo }) : DENY;
    }
    return this.listing(scoped) ?? this.issueRoutes(scoped) ?? this.pullRoutes(scoped) ?? this.pullRoute(scoped)
      ?? this.commitRoutes(scoped) ?? json(404, { message: `unhandled ${context.method} ${context.path}` });
  }

  private read(context: RepoContext, permission: string): boolean {
    return this.allows(context.token, context.repo, permission, "read");
  }

  private writer(context: RepoContext, ...permissions: string[]): FakeApp | undefined {
    if (!permissions.every((permission) => this.allows(context.token, context.repo, permission, "write"))) return undefined;
    const app = context.token?.app;
    if (app !== undefined) this.writes.push({ method: context.method, path: context.path, body: context.body, bot: app.bot });
    return app;
  }

  private listing(context: RepoContext): Answer | undefined {
    const { rest, repo } = context;
    if (context.method !== "GET" || !["/issues", "/issues/comments", "/pulls/comments"].includes(rest)) return undefined;
    if (!this.read(context, "issues") && !this.read(context, "pull_requests")) return DENY;
    const since = context.url.searchParams.get("since") ?? "";
    const all = rest === "/issues"
      ? [...this.threads.entries()].filter(([key]) => key.startsWith(`${repo.toLowerCase()}#`)).map(([, thread]) => thread.rest)
      : (rest === "/issues/comments" ? this.comments : this.reviewComments).filter((entry) => entry.repo === repo).map((entry) => entry.rest);
    const items = all.filter((item) => string(item["updated_at"]) >= since)
      .sort((a, b) => string(a["updated_at"]).localeCompare(string(b["updated_at"])));
    const page = this.paged(context, items);
    const etag = `"${createHash("sha1").update(context.url.search + JSON.stringify(page.items)).digest("hex")}"`;
    if (context.request.headers["if-none-match"] === etag) return json(304);
    return json(200, page.items, { ...page.headers, ETag: etag });
  }

  private issueRoutes(context: RepoContext): Answer | undefined {
    const { method, repo } = context;
    if (method === "POST" && context.rest === "/issues") {
      const app = this.writer(context, "issues");
      if (app === undefined) return DENY;
      const number = this.id();
      const thread = this.addThread(repo, {
        number, author: botActor(app), title: string(context.body["title"]), body: string(context.body["body"]), labels: strings(context.body["labels"]),
      });
      return json(201, { ...thread.rest, html_url: `https://github.example/${repo}/issues/${number}` });
    }
    const removed = /^\/issues\/comments\/(\d+)$/.exec(context.rest);
    if (method === "DELETE" && removed !== null) {
      if (this.writer(context, "issues") === undefined) return DENY;
      const index = this.comments.findIndex((entry) => entry.repo === repo && entry.rest["id"] === Number(removed[1]));
      if (index === -1) return json(404, { message: "no comment" });
      this.comments.splice(index, 1);
      return json(204);
    }
    const label = /^\/labels(?:\/([^/]+))?$/.exec(context.rest);
    if (label !== null) return this.labelRoute(context, label[1] === undefined ? undefined : decodeURIComponent(label[1]));
    const match = /^\/issues\/(\d+)(\/comments|\/labels(?:\/[^/]+)?)?$/.exec(context.rest);
    if (match === null) return undefined;
    const number = Number(match[1]);
    const thread = this.thread(repo, number);
    if (thread === undefined) return json(404, { message: "no issue" });
    if (match[2]?.startsWith("/labels") === true) return this.issueLabelRoute(context, thread, decodeURIComponent(match[2].slice("/labels/".length)));
    return match[2] === undefined ? this.issueRoute(context, thread) : this.commentRoute(context, number, thread);
  }

  private labelRoute(context: RepoContext, name: string | undefined): Answer | undefined {
    const known = this.labels.get(context.repo.toLowerCase()) ?? new Set<string>();
    this.labels.set(context.repo.toLowerCase(), known);
    if (context.method === "GET" && name !== undefined) {
      if (!this.read(context, "issues")) return DENY;
      return known.has(name) ? json(200, { name }) : json(404, { message: "no label" });
    }
    if (context.method === "POST" && name === undefined) {
      if (this.writer(context, "issues") === undefined) return DENY;
      known.add(string(context.body["name"]));
      return json(201, { name: context.body["name"] });
    }
    return undefined;
  }

  // GitHub creates a label it doesn't know when one is added to an issue; the broker creates it first anyway.
  private issueLabelRoute(context: RepoContext, thread: Thread, name: string): Answer | undefined {
    const current = objects(thread.rest["labels"]).map((label) => string(label["name"]));
    if (context.method === "POST" && name === "") {
      if (this.writer(context, "issues") === undefined) return DENY;
      const next = [...new Set([...current, ...strings(context.body["labels"])])];
      thread.rest["labels"] = next.map((label) => ({ name: label }));
      thread.node["labels"] = { nodes: next.map((label) => ({ name: label })) };
      return json(200, thread.rest["labels"]);
    }
    if (context.method === "DELETE" && name !== "") {
      if (this.writer(context, "issues") === undefined) return DENY;
      if (!current.includes(name)) return json(404, { message: "label not on issue" });
      const next = current.filter((label) => label !== name);
      thread.rest["labels"] = next.map((label) => ({ name: label }));
      thread.node["labels"] = { nodes: next.map((label) => ({ name: label })) };
      return json(200, thread.rest["labels"]);
    }
    return undefined;
  }

  private issueRoute(context: RepoContext, thread: Thread): Answer | undefined {
    if (context.method === "GET") return this.read(context, "issues") || this.read(context, "pull_requests") ? json(200, thread.rest) : DENY;
    if (context.method !== "PATCH") return undefined;
    if (this.writer(context, "issues") === undefined) return DENY;
    for (const key of ["state", "title", "body"]) {
      if (typeof context.body[key] === "string") thread.rest[key] = context.body[key];
    }
    if (typeof context.body["state_reason"] === "string") thread.rest["state_reason"] = context.body["state_reason"];
    if (context.body["state"] === "open") thread.rest["state_reason"] = null;
    return json(200, thread.rest);
  }

  private commentRoute(context: RepoContext, number: number, thread: Thread): Answer | undefined {
    if (context.method === "GET") {
      if (!this.read(context, "issues") && !this.read(context, "pull_requests")) return DENY;
      const page = this.paged(context, this.comments.filter((entry) => entry.repo === context.repo && entry.number === number).map((entry) => entry.rest));
      return json(200, page.items, page.headers);
    }
    if (context.method !== "POST") return undefined;
    const pull = isObject(thread.rest["pull_request"]);
    const app = this.writer(context, pull ? "pull_requests" : "issues");
    return app === undefined ? DENY : json(201, this.addComment(context.repo, number, { author: botActor(app), body: string(context.body["body"]) }));
  }

  private pullRoutes(context: RepoContext): Answer | undefined {
    const { method, repo } = context;
    if (context.rest !== "/pulls") return undefined;
    if (method === "GET") {
      if (!this.read(context, "pull_requests")) return DENY;
      const open = [...this.threads.entries()].filter(([key, thread]) => key.startsWith(`${repo.toLowerCase()}#`)
        && thread.node["__typename"] === "PullRequest" && thread.rest["state"] === "open").map(([, thread]) => this.pullRest(repo, thread));
      const page = this.paged(context, open);
      return json(200, page.items, page.headers);
    }
    if (method !== "POST") return undefined;
    const app = this.writer(context, "pull_requests");
    if (app === undefined) return DENY;
    const number = this.id();
    this.addThread(repo, { number, author: botActor(app), pull: true, headSha: this.branches.get(`${repo}:${string(context.body["head"])}`) ?? "" });
    return json(201, { number, html_url: `https://github.example/${repo}/pull/${number}` });
  }

  private pullRoute(context: RepoContext): Answer | undefined {
    const { method, repo, body } = context;
    const match = /^\/pulls\/(\d+)(\/reviews|\/merge)?$/.exec(context.rest);
    if (match === null) return undefined;
    const number = Number(match[1]);
    const thread = this.thread(repo, number);
    if (thread?.node["__typename"] !== "PullRequest") return json(404, { message: "no pull" });
    const action = match[2] ?? "";
    if (method === "GET" && action === "") return this.read(context, "pull_requests") ? json(200, this.pullRest(repo, thread)) : DENY;
    if (action === "/reviews") return this.reviewRoute(context, number, thread);
    if (method === "PUT" && action === "/merge") {
      if (this.writer(context, "contents", "pull_requests") === undefined) return DENY;
      if (string(body["sha"]) !== string(thread.node["headRefOid"])) return json(409, { message: "Head branch was modified" });
      thread.rest["state"] = "closed";
      thread.node["merged"] = true;
      return json(200, { merged: true, sha: "f".repeat(40) });
    }
    if (method === "PATCH" && action === "") {
      if (this.writer(context, "pull_requests") === undefined) return DENY;
      thread.rest["state"] = string(body["state"]) || string(thread.rest["state"]);
      return json(200, this.pullRest(repo, thread));
    }
    return undefined;
  }

  private reviewRoute(context: RepoContext, number: number, thread: Thread): Answer | undefined {
    const { method, repo, body } = context;
    if (method === "GET") {
      if (!this.read(context, "pull_requests")) return DENY;
      const page = this.paged(context, thread.reviews);
      return json(200, page.items, page.headers);
    }
    if (method !== "POST") return undefined;
    const app = this.writer(context, "pull_requests");
    if (app === undefined) return DENY;
    const state = string(body["event"]) === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : string(body["event"]);
    return json(200, this.addReview(repo, number, { author: botActor(app), state, commit: string(body["commit_id"]), body: string(body["body"]) }));
  }

  private commitRoutes(context: RepoContext): Answer | undefined {
    const { method, repo, rest, body } = context;
    const branch = /^\/branches\/(.+)$/.exec(rest);
    if (method === "GET" && branch !== null) {
      if (!this.read(context, "contents")) return DENY;
      const sha = this.branches.get(`${repo}:${decodeURIComponent(branch[1] ?? "")}`);
      return sha === undefined ? json(404, { message: "no branch" }) : json(200, { commit: { sha } });
    }
    const commit = /^\/commits\/([0-9a-f]{40})\/(pulls|check-runs)$/.exec(rest);
    if (method === "GET" && commit !== null) return this.commitRead(context, commit[1] ?? "", commit[2] === "check-runs");
    if (method === "POST" && rest === "/check-runs") {
      const app = this.writer(context, "checks");
      if (app === undefined) return DENY;
      this.addCheckRun(string(body["head_sha"]), { name: body["name"], conclusion: body["conclusion"], app: { id: app.appId } });
      return json(201, { html_url: "https://github.example/check" });
    }
    const contents = /^\/contents\/(.+)$/.exec(rest);
    if (method !== "PUT" || contents === null) return undefined;
    return this.writer(context, "contents") === undefined ? DENY : json(201, { content: { path: contents[1] }, commit: { sha: "c".repeat(40) } });
  }

  private commitRead(context: RepoContext, sha: string, checkRuns: boolean): Answer {
    if (checkRuns) {
      if (!this.read(context, "checks") && !this.read(context, "contents")) return DENY;
      const runs = this.checkRuns.get(sha) ?? [];
      const page = this.paged(context, runs);
      return json(200, { total_count: runs.length, check_runs: page.items }, page.headers);
    }
    if (!this.read(context, "pull_requests")) return DENY;
    return json(200, [...this.threads.values()].filter((thread) => thread.node["headRefOid"] === sha).map((thread) => this.pullRest(context.repo, thread)));
  }

  private pullRest(repo: string, thread: Thread): JsonObject {
    const info = this.repos.get(repo.toLowerCase());
    const fork = thread.node["isCrossRepository"] === true;
    return {
      ...thread.rest,
      merged: thread.node["merged"] === true,
      head: { sha: thread.node["headRefOid"], ref: thread.node["headRefName"], repo: { id: fork ? 999_999 : info?.id, full_name: fork ? "mallory/fork" : repo } },
      base: { ref: "main", repo: { id: info?.id, full_name: repo } },
      ...this.pullPatches.get(`${repo.toLowerCase()}#${int(thread.rest["number"]) ?? 0}`),
    };
  }
}
