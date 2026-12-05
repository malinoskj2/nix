import { createHash, randomBytes, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isObject, object, string } from "./protocol.ts";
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
  return { __typename: "Bot", login: `${app.bot}-bot`, databaseId: app.botUserId };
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
  rest: JsonObject;
  node: JsonObject;
  reviews: JsonObject[];
}

const LEVEL: Record<string, number> = { read: 1, write: 2 };

export class FakeGitHub {
  readonly apps = new Map<number, FakeApp>();
  readonly tokens = new Map<string, Token>();
  readonly mints: { bot: string; repositories: readonly string[]; permissions: Record<string, string> }[] = [];
  readonly revoked: string[] = [];
  readonly requests: { method: string; path: string; status: number }[] = [];
  readonly writes: { method: string; path: string; body: JsonObject; bot: string }[] = [];
  readonly repos = new Map<string, { id: number; private: boolean; default_branch: string }>();
  readonly threads = new Map<string, Thread>();
  readonly comments: { repo: string; rest: JsonObject; node: JsonObject }[] = [];
  readonly reviewComments: { repo: string; rest: JsonObject; node: JsonObject }[] = [];
  readonly branches = new Map<string, string>();
  readonly checkRuns = new Map<string, JsonObject[]>();
  readonly conversions = new Map<string, JsonObject>();
  readonly users = new Map<string, JsonObject>();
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

  addThread(repo: string, options: {
    number: number; author: JsonObject; title?: string; body?: string; pull?: boolean; headSha?: string; fork?: boolean;
    labels?: string[]; timeline?: JsonObject[]; edits?: JsonObject[]; createdAt?: string; state?: string; merged?: boolean;
  }): Thread {
    const created = options.createdAt ?? this.stamp();
    const nodeId = `T_${repo}_${options.number}`;
    const repoInfo = this.repos.get(repo.toLowerCase());
    const rest: JsonObject = {
      number: options.number, node_id: nodeId, updated_at: this.stamp(), created_at: created, closed_at: null,
      state: (options.state ?? "OPEN").toLowerCase(), title: options.title ?? "title", body: options.body ?? "",
      user: restUser(options.author), html_url: `https://github.example/${repo}/issues/${options.number}`,
      ...(options.pull === true ? { pull_request: {} } : {}),
    };
    const node: JsonObject = {
      __typename: options.pull === true ? "PullRequest" : "Issue", id: nodeId, number: options.number,
      title: options.title ?? "title", body: options.body ?? "", url: rest["html_url"], state: options.state ?? "OPEN",
      createdAt: created, author: options.author, editor: null,
      userContentEdits: { nodes: (options.edits ?? []).map((editor) => ({ editor })) },
      labels: { nodes: (options.labels ?? []).map((name) => ({ name })) },
      timelineItems: { nodes: options.timeline ?? [] },
      ...(options.pull === true ? {
        merged: options.merged ?? false, headRefName: `feature-${options.number}`, headRefOid: options.headSha ?? "a".repeat(40),
        isCrossRepository: options.fork === true,
        headRepository: { databaseId: options.fork === true ? 999_999 : repoInfo?.id }, baseRepository: { databaseId: repoInfo?.id },
      } : {}),
    };
    const thread = { rest, node, reviews: [] };
    this.threads.set(`${repo.toLowerCase()}#${options.number}`, thread);
    return thread;
  }

  touch(repo: string, number: number): void {
    const thread = this.threads.get(`${repo.toLowerCase()}#${number}`);
    if (thread !== undefined) thread.rest["updated_at"] = this.stamp();
  }

  addComment(repo: string, number: number, author: JsonObject, body: string, options: { edits?: JsonObject[]; viaApp?: number } = {}): JsonObject {
    const id = this.id();
    const nodeId = `IC_${id}`;
    const at = this.stamp();
    const rest: JsonObject = {
      id, node_id: nodeId, body, user: restUser(author), created_at: at, updated_at: at,
      issue_url: `${this.url}/repos/${repo}/issues/${number}`, html_url: `https://github.example/${repo}/issues/${number}#c${id}`,
      ...(options.viaApp === undefined ? {} : { performed_via_github_app: { id: options.viaApp } }),
    };
    const node: JsonObject = {
      __typename: "IssueComment", id: nodeId, body, url: rest["html_url"], createdAt: at, author, editor: null,
      userContentEdits: { nodes: (options.edits ?? []).map((editor) => ({ editor })) },
    };
    this.comments.push({ repo, rest, node });
    this.touch(repo, number);
    return rest;
  }

  addReview(repo: string, number: number, author: JsonObject, state: string, commit: string, body = ""): JsonObject {
    const thread = this.threads.get(`${repo.toLowerCase()}#${number}`);
    if (thread === undefined) throw new Error("no such pull request");
    const id = this.id();
    const at = this.stamp();
    const rest: JsonObject = {
      id, node_id: `PRR_${id}`, user: restUser(author), state, commit_id: commit, submitted_at: at, body,
      html_url: `https://github.example/${repo}/pull/${number}#r${id}`,
    };
    thread.reviews.push(rest);
    thread.node[`review:${String(rest["node_id"])}`] = {
      __typename: "PullRequestReview", id: rest["node_id"], state, body, url: rest["html_url"], submittedAt: at,
      commit: { oid: commit }, author, editor: null, userContentEdits: { nodes: [] },
    };
    this.touch(repo, number);
    return rest;
  }

  addCheckRun(sha: string, run: JsonObject): void {
    const runs = this.checkRuns.get(sha) ?? [];
    runs.push({ id: this.id(), status: "completed", completed_at: this.stamp(), html_url: "https://github.example/run", ...run });
    this.checkRuns.set(sha, runs);
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.send(response, 500, { message: error instanceof Error ? error.message : String(error) });
      });
    });
    await new Promise<void>((resolve) => { this.server?.listen(0, "127.0.0.1", resolve); });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => { this.server?.close(() => { resolve(); }); });
  }

  private send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = status === 304 ? "" : JSON.stringify(body);
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(text);
  }

  private token(request: IncomingMessage): Token | undefined {
    const match = /^token (\S+)$/.exec(request.headers.authorization ?? "");
    return match?.[1] === undefined ? undefined : this.tokens.get(match[1]);
  }

  private allows(token: Token | undefined, repo: string, permission: string, level: "read" | "write"): boolean {
    if (token === undefined) return false;
    const name = repo.split("/")[1] ?? "";
    return token.repositories.includes(name) && (LEVEL[token.permissions[permission] ?? ""] ?? 0) >= (LEVEL[level] ?? 9);
  }

  private nodeById(id: string): JsonObject | undefined {
    for (const thread of this.threads.values()) {
      if (thread.node["id"] === id) return thread.node;
      const review = thread.node[`review:${id}`];
      if (isObject(review)) return review;
    }
    return [...this.comments, ...this.reviewComments].find((entry) => entry.node["id"] === id)?.node;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? object(JSON.parse(raw)) : {};
    const url = new URL(request.url ?? "/", "http://fake");
    const method = request.method ?? "GET";
    const path = url.pathname;
    const reply = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      this.requests.push({ method, path, status });
      this.send(response, status, value, headers);
    };

    let match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (method === "POST" && match !== null) {
      const jwt = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      const [header = "", claims = "", signature = ""] = jwt.split(".");
      const iss = Number(object(JSON.parse(Buffer.from(claims, "base64url").toString()))["iss"]);
      const app = this.apps.get(iss);
      if (app === undefined || !verify("sha256", Buffer.from(`${header}.${claims}`), app.publicKey, Buffer.from(signature, "base64url"))) {
        return reply(401, { message: "bad JWT" });
      }
      if (Number(match[1]) !== app.installationId) return reply(404, { message: "no installation" });
      const repositories = (body["repositories"] as string[] | undefined) ?? [];
      const permissions = object(body["permissions"]) as Record<string, string>;
      if (repositories.some((name) => !app.repos.some((repo) => repo.split("/")[1] === name))) return reply(422, { message: "not installed" });
      for (const [permission, level] of Object.entries(permissions)) {
        if (permission !== "metadata" && (LEVEL[app.permissions[permission] ?? ""] ?? 0) < (LEVEL[level] ?? 9)) return reply(422, { message: `no ${permission}` });
      }
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      this.tokens.set(token, { app, repositories, permissions });
      this.mints.push({ bot: app.bot, repositories, permissions });
      return reply(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    match = /^\/app\/installations\/(\d+)$/.exec(path);
    if (method === "GET" && match !== null) {
      const jwt = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      const [header = "", claims = "", signature = ""] = jwt.split(".");
      const app = this.apps.get(Number(object(JSON.parse(Buffer.from(claims, "base64url").toString() || "{}"))["iss"]));
      if (app === undefined || !verify("sha256", Buffer.from(`${header}.${claims}`), app.publicKey, Buffer.from(signature, "base64url"))) {
        return reply(401, { message: "bad JWT" });
      }
      return Number(match[1]) === app.installationId ? reply(200, { id: app.installationId, app_id: app.appId }) : reply(404, { message: "Not Found" });
    }
    if (method === "DELETE" && path === "/installation/token") {
      const match2 = /^token (\S+)$/.exec(request.headers.authorization ?? "");
      if (match2?.[1] !== undefined) {
        this.revoked.push(createHash("sha256").update(match2[1]).digest("hex"));
        this.tokens.delete(match2[1]);
      }
      return reply(204, {});
    }
    match = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (method === "POST" && match !== null) {
      const converted = this.conversions.get(match[1] ?? "");
      return converted === undefined ? reply(404, { message: "bad code" }) : reply(201, converted);
    }
    match = /^\/users\/([^/]+)$/.exec(path);
    if (method === "GET" && match !== null) {
      const user = this.users.get(decodeURIComponent(match[1] ?? ""));
      return user === undefined ? reply(404, { message: "no user" }) : reply(200, user);
    }

    const token = this.token(request);
    if (method === "POST" && path === "/graphql") {
      if (token === undefined) return reply(401, { message: "no token" });
      const variables = object(body["variables"]);
      if (Array.isArray(variables["ids"])) {
        return reply(200, { data: { nodes: variables["ids"].map((id: unknown) => this.nodeById(String(id)) ?? null) } });
      }
      const repo = `${string(variables["owner"])}/${string(variables["name"])}`;
      const thread = this.threads.get(`${repo.toLowerCase()}#${String(variables["number"])}`);
      if (thread === undefined) return reply(200, { data: { repository: { issueOrPullRequest: null } } });
      const comments = this.comments.filter((entry) => entry.repo === repo && String(entry.rest["issue_url"]).endsWith(`/${String(variables["number"])}`));
      const reviews = Object.entries(thread.node).filter(([key]) => key.startsWith("review:")).map(([, value]) => value);
      return reply(200, { data: { repository: { issueOrPullRequest: {
        ...thread.node, comments: { nodes: comments.map((entry) => entry.node) },
        reviews: { nodes: reviews.map((review) => ({ ...object(review), comments: { nodes: [] } })) },
      } } } });
    }

    match = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (match === null) return reply(404, { message: "not found" });
    const repo = match[1] ?? "";
    const rest = match[2] ?? "";
    const info = this.repos.get(repo.toLowerCase());
    if (info === undefined) return reply(404, { message: "no repo" });
    const read = (permission: string) => this.allows(token, repo, permission, "read");
    const write = (permission: string) => this.allows(token, repo, permission, "write");
    const deny = () => reply(403, { message: "Resource not accessible by integration" });
    const record = () => { this.writes.push({ method, path, body, bot: token?.app.bot ?? "" }); };
    const since = url.searchParams.get("since") ?? "";

    if (method === "GET" && rest === "") return read("metadata") || token !== undefined ? reply(200, { ...info, full_name: repo }) : deny();
    if (method === "GET" && (rest === "/issues" || rest === "/issues/comments" || rest === "/pulls/comments")) {
      if (!read("issues") && !read("pull_requests")) return deny();
      let items: JsonObject[];
      if (rest === "/issues") {
        items = [...this.threads.entries()].filter(([key]) => key.startsWith(`${repo.toLowerCase()}#`)).map(([, thread]) => thread.rest);
      } else {
        items = (rest === "/issues/comments" ? this.comments : this.reviewComments).filter((entry) => entry.repo === repo).map((entry) => entry.rest);
      }
      items = items.filter((item) => string(item["updated_at"]) >= since).sort((a, b) => string(a["updated_at"]).localeCompare(string(b["updated_at"])));
      const page = Number(url.searchParams.get("page") ?? "1");
      if (page > 1) items = [];
      const etag = `"${createHash("sha1").update(url.search + JSON.stringify(items)).digest("hex")}"`;
      if (request.headers["if-none-match"] === etag) return reply(304, {});
      return reply(200, items, { ETag: etag });
    }
    if (method === "POST" && rest === "/issues") {
      if (!write("issues")) return deny();
      record();
      const number = this.id();
      const thread = this.addThread(repo, { number, author: botActor(token?.app as FakeApp), title: string(body["title"]), body: string(body["body"]) });
      return reply(201, { ...thread.rest, html_url: `https://github.example/${repo}/issues/${number}` });
    }
    match = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
    if (match !== null) {
      const thread = this.threads.get(`${repo.toLowerCase()}#${match[1] ?? ""}`);
      if (thread === undefined) return reply(404, { message: "no issue" });
      const pull = isObject(thread.rest["pull_request"]);
      if (method === "GET" && match[2] === undefined) return read("issues") || read("pull_requests") ? reply(200, thread.rest) : deny();
      if (method === "POST" && match[2] !== undefined) {
        if (!(write("issues") || (pull && write("pull_requests")))) return deny();
        record();
        return reply(201, this.addComment(repo, Number(match[1]), botActor(token?.app as FakeApp), string(body["body"])));
      }
      if (method === "PATCH" && match[2] === undefined) {
        if (!write("issues")) return deny();
        record();
        thread.rest["state"] = string(body["state"]) || string(thread.rest["state"]);
        return reply(200, thread.rest);
      }
    }
    if (method === "GET" && rest === "/pulls") {
      if (!read("pull_requests")) return deny();
      return reply(200, [...this.threads.entries()].filter(([key, thread]) => key.startsWith(`${repo.toLowerCase()}#`)
        && thread.node["__typename"] === "PullRequest" && thread.rest["state"] === "open")
        .map(([, thread]) => this.pullRest(repo, thread)));
    }
    if (method === "POST" && rest === "/pulls") {
      if (!write("pull_requests")) return deny();
      record();
      const number = this.id();
      this.addThread(repo, { number, author: botActor(token?.app as FakeApp), pull: true, headSha: this.branches.get(`${repo}:${string(body["head"])}`) ?? "" });
      return reply(201, { number, html_url: `https://github.example/${repo}/pull/${number}` });
    }
    match = /^\/pulls\/(\d+)(\/reviews|\/merge)?$/.exec(rest);
    if (match !== null) {
      const thread = this.threads.get(`${repo.toLowerCase()}#${match[1] ?? ""}`);
      if (thread?.node["__typename"] !== "PullRequest") return reply(404, { message: "no pull" });
      if (method === "GET" && match[2] === undefined) return read("pull_requests") ? reply(200, this.pullRest(repo, thread)) : deny();
      if (method === "GET" && match[2] === "/reviews") return read("pull_requests") ? reply(200, thread.reviews) : deny();
      if (method === "POST" && match[2] === "/reviews") {
        if (!write("pull_requests")) return deny();
        record();
        return reply(200, this.addReview(repo, Number(match[1]), botActor(token?.app as FakeApp), string(body["event"]) === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : string(body["event"]), string(body["commit_id"]), string(body["body"])));
      }
      if (method === "PUT" && match[2] === "/merge") {
        if (!write("contents") || !write("pull_requests")) return deny();
        record();
        if (string(body["sha"]) !== string(thread.node["headRefOid"])) return reply(409, { message: "Head branch was modified" });
        thread.rest["state"] = "closed";
        return reply(200, { merged: true, sha: "f".repeat(40) });
      }
    }
    match = /^\/branches\/(.+)$/.exec(rest);
    if (method === "GET" && match !== null) {
      if (!read("contents")) return deny();
      const sha = this.branches.get(`${repo}:${decodeURIComponent(match[1] ?? "")}`);
      return sha === undefined ? reply(404, { message: "no branch" }) : reply(200, { commit: { sha } });
    }
    match = /^\/commits\/([0-9a-f]{40})\/(pulls|check-runs)$/.exec(rest);
    if (method === "GET" && match !== null) {
      if (match[2] === "check-runs") return read("checks") || read("contents") ? reply(200, { check_runs: this.checkRuns.get(match[1] ?? "") ?? [] }) : deny();
      if (!read("pull_requests")) return deny();
      return reply(200, [...this.threads.values()].filter((thread) => thread.node["headRefOid"] === match?.[1]).map((thread) => this.pullRest(repo, thread)));
    }
    if (method === "POST" && rest === "/check-runs") {
      if (!write("checks")) return deny();
      record();
      this.addCheckRun(string(body["head_sha"]), { name: body["name"], conclusion: body["conclusion"], app: { id: token?.app.appId } });
      return reply(201, { html_url: "https://github.example/check" });
    }
    match = /^\/contents\/(.+)$/.exec(rest);
    if (method === "PUT" && match !== null) {
      if (!write("contents")) return deny();
      record();
      return reply(201, { content: { path: match[1] }, commit: { sha: "c".repeat(40) } });
    }
    return reply(404, { message: `unhandled ${method} ${path}` });
  }

  private pullRest(repo: string, thread: Thread): JsonObject {
    const info = this.repos.get(repo.toLowerCase());
    const fork = thread.node["isCrossRepository"] === true;
    return {
      ...thread.rest,
      head: { sha: thread.node["headRefOid"], ref: thread.node["headRefName"], repo: { id: fork ? 999_999 : info?.id, full_name: fork ? "mallory/fork" : repo } },
      base: { ref: "main", repo: { id: info?.id, full_name: repo } },
    };
  }
}
