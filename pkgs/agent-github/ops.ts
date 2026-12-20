import { granted, readPermissions, role } from "./apps.ts";
import type { Permissions } from "./apps.ts";
import { validBranch } from "../agent-push/push.ts";
import { checkApp, hasRepo } from "./config.ts";
import type { BotConfig, Config } from "./config.ts";
import { flowStatus, requireFlow } from "./flow.ts";
import { fingerprint, HttpError } from "./github.ts";
import type { GitHub } from "./github.ts";
import type { Inbox } from "./inbox.ts";
import * as policy from "./policy.ts";
import {
  array, BRANCH, int, isObject, ITEM, object, objects, optionalString, Refused, REPO, requireNumber, requireString, SHA,
  string,
} from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import type { State } from "./state.ts";

const READ_TOKEN_LIMIT = 20;
const REVOKE_RETRY = 5000;
const MAX_REVOKE_BACKOFF = 5 * 60_000;
const UPSTREAM_TOKEN_LIFETIME = 60 * 60_000;
const READ_TOKEN_TTL = 10 * 60_000;
const MAX_FILES = 10;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_EVIDENCE = 12 * 1024 * 1024;
const MAX_PAGES = 30;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/;
const HOUR = 3600_000;
const WRITES_PER_HOUR = 120;
const EVIDENCE_BYTES_PER_HOUR = 64 * 1024 * 1024;

// Every op is one or the other, and an op in neither is refused before it runs, so a new write
// can't reach GitHub without the opt-in gate. Writes run only for a repository whose clone opted
// in; evidence is gated on the pull request's repository, not on the host's evidence store.
export const WRITES: ReadonlySet<string> = new Set(["issue-ensure", "comment", "issue-close", "pr-open", "review", "check", "evidence", "merge", "pr-close"]);
export const READS: ReadonlySet<string> = new Set(["whoami", "status", "read-token", "revoke", "read", "inbox", "sync"]);

const FAILING = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);

function names(runs: readonly JsonObject[]): string {
  return [...new Set(runs.map((run) => string(run["name"])))].join(", ");
}

class RateLimit {
  private readonly limit: number;
  private readonly window: number;
  private readonly spent = new Map<string, { at: number; amount: number }[]>();

  constructor(limit: number, window: number) {
    this.limit = limit;
    this.window = window;
  }

  take(key: string, amount: number, what: string): void {
    const now = Date.now();
    const recent = (this.spent.get(key) ?? []).filter((entry) => now - entry.at < this.window);
    if (recent.reduce((sum, entry) => sum + entry.amount, 0) + amount > this.limit) {
      throw new Refused(`${key} is over its hourly limit for ${what}; try again later`);
    }
    recent.push({ at: now, amount });
    this.spent.set(key, recent);
  }
}

interface ReadToken {
  readonly bot: string;
  readonly token: string;
  readonly expires: number;
  readonly upstream: number;
  timer: NodeJS.Timeout;
  failures: number;
}

export interface Limits {
  readonly readTokenTtl?: number;
  readonly revokeRetry?: number;
  readonly writesPerHour?: number;
  readonly evidenceBytesPerHour?: number;
}

export class Operations {
  private readonly config: Config;
  private readonly github: GitHub;
  private readonly inbox: Inbox;
  private readonly state: State;
  private readonly log: Log;
  private readonly readTokens = new Map<string, ReadToken>();
  private readonly readTokenTtl: number;
  private readonly revokeRetry: number;
  private readonly writes: RateLimit;
  private readonly evidenceBytes: RateLimit;

  constructor({ config, github, inbox, state, log, limits = {} }: {
    config: Config; github: GitHub; inbox: Inbox; state: State; log: Log; limits?: Limits;
  }) {
    this.config = config;
    this.github = github;
    this.inbox = inbox;
    this.state = state;
    this.log = log;
    this.readTokenTtl = limits.readTokenTtl ?? READ_TOKEN_TTL;
    this.revokeRetry = limits.revokeRetry ?? REVOKE_RETRY;
    this.writes = new RateLimit(limits.writesPerHour ?? WRITES_PER_HOUR, HOUR);
    this.evidenceBytes = new RateLimit(limits.evidenceBytesPerHour ?? EVIDENCE_BYTES_PER_HOUR, HOUR);
  }

  async handle(botName: string, request: JsonObject): Promise<JsonObject> {
    const bot = this.config.bots[botName];
    if (bot === undefined) throw new Refused(`${botName} has no GitHub App configured`);
    const op = string(request["op"]);
    if (WRITES.has(op)) await requireFlow(this.config.clones, this.repo(bot, request));
    else if (!READS.has(op)) throw new Refused(`unknown op ${JSON.stringify(op).slice(0, 40)}`);
    switch (op) {
      case "whoami":
        return {
          ok: true, bot: bot.bot, slug: bot.slug, configured: bot.appId !== undefined && bot.installationId !== undefined,
          repos: bot.repos, ops: role(bot.bot)?.ops ?? [], check: role(bot.bot)?.check ?? null,
        };
      case "status": {
        const status = await flowStatus(this.config.clones, this.repo(bot, request));
        return { ok: true, ...status };
      }
      case "read-token": return this.readToken(bot, request);
      case "revoke": return this.revoke(bot, request);
      case "read": return this.read(bot, request);
      case "inbox": return this.inboxOp(bot, request);
      case "sync": return this.sync(bot, request);
      case "issue-ensure": return this.issueEnsure(bot, request);
      case "comment": return this.comment(bot, request);
      case "issue-close": return this.issueClose(bot, request);
      case "pr-open": return this.prOpen(bot, request);
      case "review": return this.review(bot, request);
      case "check": return this.check(bot, request);
      case "evidence": return this.evidence(bot, request);
      case "merge": return this.merge(bot, request);
      case "pr-close": return this.prClose(bot, request);
      default: throw new Refused(`unknown op ${JSON.stringify(op).slice(0, 40)}`);
    }
  }

  private repo(bot: BotConfig, request: JsonObject): string {
    const repo = requireString(request, "repo", REPO, "repo (owner/name)");
    const canonical = hasRepo(bot, repo);
    if (canonical === undefined) throw new Refused(`${repo} isn't one of ${bot.bot}'s repositories (agentBroker.github.bots.${bot.bot}.repos)`);
    return canonical;
  }

  // Visibility is read live before every write, and only an explicit `private: true` counts as private.
  private async info(repo: string, token?: string): Promise<{ private: boolean; defaultBranch: string }> {
    const body = object(await this.github.call(token ?? await this.inbox.token(repo), "GET", `/repos/${repo}`));
    return { private: body["private"] === true, defaultBranch: string(body["default_branch"]) || "main" };
  }

  private async outgoing(repo: string, texts: readonly string[]): Promise<void> {
    if (!(await this.info(repo)).private) policy.publicSafe(texts);
    await policy.scan(texts);
  }

  // Write tokens live for one operation: minted here and revoked as soon as it finishes.
  private async write<T>(bot: BotConfig, repo: string, permissions: Permissions, use: (token: string) => Promise<T>): Promise<T> {
    return this.writeFor(bot.bot, { bot, repo, permissions }, use);
  }

  // `requester` is the bot whose hourly budget pays, which differs from the App writing for evidence.
  private async writeFor<T>(requester: string, target: { bot: BotConfig; repo: string; permissions: Permissions }, use: (token: string) => Promise<T>): Promise<T> {
    const { bot, repo, permissions } = target;
    for (const [permission, level] of Object.entries(permissions)) {
      if (!granted(bot.bot, permission, level)) throw new Refused(`${bot.slug} has no ${permission}: ${level}`);
    }
    this.writes.take(requester, 1, "GitHub writes");
    return this.github.withToken(bot, repo, permissions, use);
  }

  async close(): Promise<void> {
    const entries = [...this.readTokens.values()];
    this.readTokens.clear();
    for (const entry of entries) clearTimeout(entry.timer);
    for (const entry of entries) {
      await this.github.revoke(entry.token).catch((error: unknown) => {
        this.log({ event: "revoke-failed", bot: entry.bot, error: error instanceof Error ? error.message.slice(0, 200) : "error" });
      });
    }
    await this.github.revokeCached();
  }

  private async reader(repo: string): Promise<string> {
    return this.inbox.token(repo);
  }

  private done(bot: BotConfig, op: string, fields: JsonObject): JsonObject {
    this.log({ event: "served", bot: bot.bot, op, ...Object.fromEntries(Object.entries(fields).filter(([key]) => ["repo", "number", "sha"].includes(key))) });
    return { ok: true, ...fields };
  }

  // A read token a client never hands back is revoked by the broker when its time is up anyway, and a
  // failed revocation is retried until GitHub confirms it or the token has expired there.
  private async readToken(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const repo = this.repo(bot, request);
    this.pruneReadTokens();
    if ([...this.readTokens.values()].filter((entry) => entry.bot === bot.bot).length >= READ_TOKEN_LIMIT) {
      throw new Refused("too many read tokens are outstanding; finish the running ghbot gh commands first");
    }
    const minted = await this.github.mint(bot, repo, readPermissions(bot.bot));
    const key = fingerprint(minted.token);
    const expires = Date.now() + this.readTokenTtl;
    const upstream = Date.parse(minted.expires);
    this.readTokens.set(key, {
      bot: bot.bot, token: minted.token, expires, failures: 0,
      upstream: Number.isFinite(upstream) ? upstream : Date.now() + UPSTREAM_TOKEN_LIFETIME,
      timer: this.revokeLater(key, this.readTokenTtl),
    });
    return this.done(bot, "read-token", { repo, token: minted.token, expires: new Date(expires).toISOString() });
  }

  private revokeLater(key: string, delay: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      void this.autoRevoke(key);
    }, delay);
    timer.unref();
    return timer;
  }

  private async autoRevoke(key: string): Promise<void> {
    const entry = this.readTokens.get(key);
    if (entry === undefined) return;
    if (Date.now() >= entry.upstream) {
      this.readTokens.delete(key);
      this.log({ event: "read-token-expired", bot: entry.bot, failures: entry.failures });
      return;
    }
    try {
      await this.expire(key);
    } catch (error) {
      entry.failures++;
      this.log({ event: "revoke-failed", bot: entry.bot, failures: entry.failures, error: error instanceof Error ? error.message.slice(0, 200) : "error" });
      const backoff = Math.min(this.revokeRetry * 2 ** (entry.failures - 1), MAX_REVOKE_BACKOFF);
      entry.timer = this.revokeLater(key, Math.max(0, Math.min(backoff, entry.upstream - Date.now())));
    }
  }

  private pruneReadTokens(): void {
    for (const [key, entry] of this.readTokens) {
      if (Date.now() >= entry.upstream) {
        clearTimeout(entry.timer);
        this.readTokens.delete(key);
      }
    }
  }

  private async expire(key: string): Promise<void> {
    const entry = this.readTokens.get(key);
    if (entry === undefined) return;
    await this.github.revoke(entry.token);
    clearTimeout(entry.timer);
    this.readTokens.delete(key);
  }

  private async revoke(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const key = fingerprint(requireString(request, "token"));
    const entry = this.readTokens.get(key);
    if (entry?.bot !== bot.bot) throw new Refused("that token wasn't minted for this bot, or has been revoked");
    try {
      await this.expire(key);
    } catch (error) {
      throw new Refused("GitHub didn't confirm the revocation; the broker retries when the token's time is up", { cause: error });
    }
    return { ok: true };
  }

  private async read(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const repo = this.repo(bot, request);
    return { ok: true, thread: await this.inbox.read(repo, requireNumber(request, "number")) };
  }

  private inboxOp(bot: BotConfig, request: JsonObject): JsonObject {
    const ack = array(request["ack"]).filter((id): id is string => typeof id === "string");
    const removed = ack.length > 0 ? this.state.ack(bot.bot, ack) : 0;
    if (removed > 0) this.state.save();
    return { ok: true, acked: removed, events: this.state.queue(bot.bot) };
  }

  private async sync(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const repos = request["repo"] === undefined ? bot.repos : [this.repo(bot, request)];
    const failed: string[] = [];
    for (const repo of repos) {
      try {
        await this.inbox.poll(repo);
      } catch (error) {
        failed.push(`${repo}: ${error instanceof Error ? error.message.slice(0, 200) : "error"}`);
      }
    }
    return { ok: true, pending: this.state.queue(bot.bot).length, failed };
  }

  private async issueEnsure(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "issue-ensure");
    const repo = this.repo(bot, request);
    const item = requireString(request, "item", ITEM, "item (an Orca item id)");
    const title = policy.title(request["title"]);
    const text = policy.body(request["body"]);
    const labels = policy.validLabels(request["labels"]);
    const marker = `<!-- orca-item: ${item} -->`;
    const known = this.state.issue(repo, item);
    if (known !== undefined) return this.done(bot, "issue-ensure", { repo, number: known, created: false });
    const found = await this.markedIssue(repo, marker);
    if (found !== undefined) {
      const number = int(found["number"]) ?? 0;
      this.state.setIssue(repo, item, number);
      this.state.save();
      return this.done(bot, "issue-ensure", { repo, number, created: false, url: string(found["html_url"]) });
    }
    await this.outgoing(repo, [title, text]);
    const created = object(await this.write(bot, repo, { issues: "write" }, async (token) => this.github.call(token, "POST", `/repos/${repo}/issues`, {
      title, body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}\n${marker}`, ...(labels.length > 0 ? { labels } : {}),
    })));
    const number = int(created["number"]) ?? 0;
    this.state.setIssue(repo, item, number);
    this.state.save();
    return this.done(bot, "issue-ensure", { repo, number, created: true, url: string(created["html_url"]) });
  }

  // A marker only binds an issue a bot wrote and nobody weaker has edited since; pull requests never count.
  private async markedIssue(repo: string, marker: string): Promise<JsonObject | undefined> {
    const listed = await this.github.pages(await this.reader(repo), `/repos/${repo}/issues?state=all&per_page=100`, { maxPages: MAX_PAGES });
    const candidates = listed.items.filter((issue) => !isObject(issue["pull_request"]) && string(issue["body"]).includes(marker)
      && this.inbox.classifyRest(issue["user"]).level === "bot");
    if (candidates.length === 0) return undefined;
    const trust = await this.inbox.trusted(repo, candidates.map((issue) => string(issue["node_id"])));
    return candidates.find((issue) => trust.get(string(issue["node_id"]))?.level === "bot");
  }

  private async thread(repo: string, number: number): Promise<JsonObject> {
    try {
      return object(await this.github.call(await this.reader(repo), "GET", `/repos/${repo}/issues/${number}`));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) throw new Refused(`${repo}#${number} doesn't exist`);
      throw error;
    }
  }

  private async comment(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "comment");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const item = optionalString(request, "item", ITEM);
    const text = policy.body(request["body"]);
    const pull = isObject((await this.thread(repo, number))["pull_request"]);
    const permissions: Permissions = pull && !granted(bot.bot, "issues", "write") ? { pull_requests: "write" } : { issues: "write" };
    if (!pull && !granted(bot.bot, "issues", "write")) throw new Refused(`${bot.bot} comments only on pull requests`);
    await this.outgoing(repo, [text]);
    const created = object(await this.write(bot, repo, permissions, async (token) => this.github.call(token, "POST", `/repos/${repo}/issues/${number}/comments`, {
      body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}`,
    })));
    return this.done(bot, "comment", { repo, number, url: string(created["html_url"]) });
  }

  private async issueClose(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "issue-close");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const issue = await this.thread(repo, number);
    if (isObject(issue["pull_request"])) throw new Refused(`#${number} is a pull request; merging closes it`);
    const reason = request["reason"] === "not_planned" ? "not_planned" : "completed";
    const text = request["body"] === undefined ? undefined : policy.body(request["body"]);
    if (text !== undefined) await this.outgoing(repo, [text]);
    await this.write(bot, repo, { issues: "write" }, async (token) => {
      if (text !== undefined) {
        await this.github.call(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, undefined)}` });
      }
      await this.github.call(token, "PATCH", `/repos/${repo}/issues/${number}`, { state: "closed", state_reason: reason });
    });
    return this.done(bot, "issue-close", { repo, number });
  }

  private async prOpen(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "pr-open");
    const repo = this.repo(bot, request);
    const head = requireString(request, "head", BRANCH, "head (a branch name)");
    if (!validBranch(head)) throw new Refused("head must be a plain branch name");
    const issue = requireNumber(request, "issue");
    const item = optionalString(request, "item", ITEM);
    const title = policy.title(request["title"]);
    let text = policy.body(request["body"]);
    const { defaultBranch } = await this.info(repo);
    const base = optionalString(request, "base", BRANCH) ?? defaultBranch;
    if (!validBranch(base)) throw new Refused("base must be a plain branch name");
    if (head === base) throw new Refused("head and base are the same branch");
    const linked = await this.thread(repo, issue);
    if (isObject(linked["pull_request"])) throw new Refused(`#${issue} is a pull request, not an issue`);
    const reader = await this.reader(repo);
    let branch: JsonObject;
    try {
      branch = object(await this.github.call(reader, "GET", `/repos/${repo}/branches/${encodeURIComponent(head)}`));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) throw new Refused(`${head} isn't on ${repo}; push it with ghbot push first`);
      throw error;
    }
    const sha = string(object(branch["commit"])["sha"]);
    if (!this.state.pushed(repo, sha)) {
      throw new Refused(`${head} is at ${sha.slice(0, 12)}, which the broker didn't push; push it with ghbot push first`);
    }
    if (!new RegExp(`\\b(?:Closes|Fixes|Resolves) #${issue}\\b`, "i").test(text)) text = `${text}\n\nCloses #${issue}`;
    await this.outgoing(repo, [title, text]);
    const created = object(await this.write(bot, repo, { pull_requests: "write", contents: "read" }, async (token) => this.github.call(token, "POST", `/repos/${repo}/pulls`, {
      title, head, base, body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}`, maintainer_can_modify: false,
    })));
    return this.done(bot, "pr-open", { repo, number: int(created["number"]) ?? 0, sha, url: string(created["html_url"]) });
  }

  private async pull(repo: string, number: number): Promise<JsonObject> {
    try {
      return object(await this.github.call(await this.reader(repo), "GET", `/repos/${repo}/pulls/${number}`));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) throw new Refused(`${repo}#${number} isn't a pull request`);
      throw error;
    }
  }

  private async review(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const event = string(request["event"]).toUpperCase().replaceAll("-", "_");
    if (event === "APPROVE" || event === "APPROVED") throw new Refused("bots never approve; approval is the owner's alone");
    policy.allowed(bot.bot, "review");
    if (event !== "COMMENT" && event !== "REQUEST_CHANGES") throw new Refused("event must be comment or request-changes");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const sha = requireString(request, "sha", SHA, "sha (the full head commit you reviewed)");
    const notes = objects(request["notes"]).slice(0, 51);
    if (notes.length > 50) throw new Refused("at most 50 line notes per review");
    const comments = notes.map((note) => {
      const path = string(note["path"]);
      const line = int(note["line"]);
      if (!/^[^\0]{1,400}$/.test(path) || path.startsWith("/") || path.split("/").includes("..") || line === undefined || line <= 0) {
        throw new Refused("each note needs a repository path and a positive line");
      }
      return { path, line, side: "RIGHT", body: policy.body(note["body"], "note") };
    });
    const text = request["body"] === undefined && event === "COMMENT" && comments.length > 0 ? "" : policy.body(request["body"]);
    const pull = await this.pull(repo, number);
    if (string(pull["state"]) !== "open") throw new Refused(`#${number} isn't open`);
    if (string(object(pull["head"])["sha"]) !== sha) throw new Refused(`#${number}'s head moved past ${sha.slice(0, 12)}; review the new head`);
    await this.outgoing(repo, [text, ...comments.map((comment) => comment.body)]);
    const created = object(await this.write(bot, repo, { pull_requests: "write" }, async (token) => this.github.call(token, "POST", `/repos/${repo}/pulls/${number}/reviews`, {
      commit_id: sha, event, body: text === "" ? text : `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, undefined)}`,
      ...(comments.length > 0 ? { comments } : {}),
    })));
    return this.done(bot, "review", { repo, number, sha, url: string(created["html_url"]) });
  }

  private async check(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "check");
    const name = role(bot.bot)?.check;
    if (name === undefined) throw new Refused(`${bot.bot} has no check`);
    const repo = this.repo(bot, request);
    const sha = requireString(request, "sha", SHA, "sha (a full commit id)");
    const conclusion = string(request["conclusion"]);
    if (!["success", "failure", "neutral"].includes(conclusion)) throw new Refused("conclusion must be success, failure or neutral");
    const summary = policy.body(request["summary"], "summary");
    const title = request["title"] === undefined ? `${name}: ${conclusion}` : policy.title(request["title"]);
    const pulls = objects(await this.github.call(await this.reader(repo), "GET", `/repos/${repo}/commits/${sha}/pulls`));
    const open = pulls.find((pull) => string(pull["state"]) === "open" && string(object(pull["head"])["sha"]) === sha
      && string(object(object(pull["head"])["repo"])["full_name"]).toLowerCase() === repo.toLowerCase());
    if (open === undefined) throw new Refused(`${sha.slice(0, 12)} isn't the head of an open pull request in ${repo}`);
    await this.outgoing(repo, [title, summary]);
    const created = object(await this.write(bot, repo, { checks: "write" }, async (token) => this.github.call(token, "POST", `/repos/${repo}/check-runs`, {
      name, head_sha: sha, status: "completed", conclusion, output: { title, summary },
    })));
    return this.done(bot, "check", { repo, number: int(open["number"]) ?? 0, sha, check: name, url: string(created["html_url"]) });
  }

  private async evidence(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "evidence");
    const target = this.config.evidence;
    if (target === undefined) throw new Refused("no evidence repository is configured (agentBroker.github.evidence.repo)");
    const writer = this.config.bots[target.writer];
    if (writer === undefined) throw new Refused("the evidence writer bot isn't configured");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const files = objects(request["files"]);
    if (files.length === 0 || files.length > MAX_FILES) throw new Refused(`send between 1 and ${MAX_FILES} files`);
    const decoded = files.map((file) => policy.evidenceFile(string(file["name"]), file["data"], MAX_FILE));
    const total = decoded.reduce((sum, file) => sum + file.data.length, 0);
    if (total > MAX_EVIDENCE) throw new Refused(`evidence is over ${MAX_EVIDENCE >> 20} MiB in one request`);
    await policy.scan(decoded.map((file) => file.text));
    this.evidenceBytes.take(bot.bot, total, "evidence bytes");
    const stamp = new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const links = await this.writeFor(bot.bot, { bot: writer, repo: target.repo, permissions: { contents: "write" } }, async (token) => {
      if (!(await this.info(target.repo, token)).private) throw new Refused(`${target.repo} is public; evidence only goes to a private repository`);
      const written: JsonObject[] = [];
      for (const file of decoded) {
        const path = `${repo.replace("/", "-")}/${number}/${bot.bot}/${stamp}-${file.name}`;
        const reply = object(await this.github.call(token, "PUT", `/repos/${target.repo}/contents/${path}`, {
          message: `Evidence from ${role(bot.bot)?.name ?? bot.bot} for ${repo}#${number}`, content: file.data.toString("base64"),
        }));
        const commit = string(object(reply["commit"])["sha"]);
        const url = `${this.config.gitBase}/${target.repo}/blob/${commit}/${path}?raw=true`;
        written.push({ name: file.name, url, markdown: IMAGE_FILE.test(file.name) ? `![${file.name}](${url})` : `[${file.name}](${url})` });
      }
      return written;
    });
    return this.done(bot, "evidence", { repo, number, files: links });
  }

  private async merge(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "merge");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const sha = requireString(request, "sha", SHA, "sha (the full commit the owner approved)");
    const owner = this.config.ownerUserId;
    if (owner === undefined) throw new Refused("agentBroker.github.ownerUserId isn't set, so no approval can be checked");
    const pull = await this.pull(repo, number);
    if (string(pull["state"]) !== "open") throw new Refused(`#${number} isn't open`);
    const head = object(pull["head"]);
    if (string(head["sha"]) !== sha) throw new Refused(`#${number}'s head is ${string(head["sha"]).slice(0, 12)}, not ${sha.slice(0, 12)}`);
    const headRepo = int(object(head["repo"])["id"]);
    const baseRepo = int(object(object(pull["base"])["repo"])["id"]);
    if (headRepo === undefined || baseRepo === undefined || headRepo !== baseRepo) throw new Refused("fork pull requests are never merged by a bot");

    const reader = await this.reader(repo);
    await this.ownerApproved(reader, { repo, number, sha, owner });
    await this.checksGreen(reader, repo, sha);
    const merged = await this.write(bot, repo, { contents: "write", pull_requests: "write" }, async (token) => {
      try {
        return object(await this.github.call(token, "PUT", `/repos/${repo}/pulls/${number}/merge`, { sha, merge_method: "rebase" }));
      } catch (error) {
        if (error instanceof HttpError && [405, 409, 422].includes(error.status)) throw new Refused(`GitHub refused the merge: ${error.detail || error.status}`);
        throw error;
      }
    });
    return this.done(bot, "merge", { repo, number, sha, merged: string(merged["sha"]) });
  }

  private async prClose(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "pr-close");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const pull = await this.pull(repo, number);
    if (pull["merged"] === true) throw new Refused(`#${number} is already merged`);
    if (string(pull["state"]) !== "open") throw new Refused(`#${number} isn't open`);
    const text = request["body"] === undefined ? undefined : policy.body(request["body"]);
    if (text !== undefined) await this.outgoing(repo, [text]);
    await this.write(bot, repo, { pull_requests: "write" }, async (token) => {
      if (text !== undefined) {
        await this.github.call(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, undefined)}` });
      }
      await this.github.call(token, "PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
    });
    return this.done(bot, "pr-close", { repo, number });
  }

  // The owner's latest decisive review decides, so every page is read; a list the broker can't finish refuses.
  private async ownerApproved(reader: string, pull: { repo: string; number: number; sha: string; owner: number }): Promise<void> {
    const { repo, number, sha, owner } = pull;
    const reviews = await this.github.pages(reader, `/repos/${repo}/pulls/${number}/reviews?per_page=100`, { maxPages: MAX_PAGES });
    if (!reviews.complete) throw new Refused(`#${number} has more reviews than the broker reads (${MAX_PAGES * 100}); merge it by hand`);
    const last = reviews.items.filter((review) => {
      const user = object(review["user"]);
      return int(user["id"]) === owner && string(user["type"]) === "User"
        && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(string(review["state"]));
    }).at(-1);
    if (last === undefined || string(last["state"]) !== "APPROVED" || string(last["commit_id"]) !== sha) {
      throw new Refused(`the owner hasn't approved #${number} at ${sha.slice(0, 12)}; their latest review decides, and it must be an approval of that exact commit`);
    }
  }

  // Each check counts by its newest run from the App bound to it, so a look-alike name from another App,
  // or an older green run behind a newer one, proves nothing. Required checks must be a plain success.
  private async checksGreen(reader: string, repo: string, sha: string): Promise<void> {
    const required = this.config.requiredChecks.map((check) => ({ name: check.name, appId: checkApp(this.config, check) }));
    const unbound = required.filter((check) => check.appId === undefined).map((check) => check.name);
    if (unbound.length > 0) throw new Refused(`no App ID is configured for the required checks ${unbound.join(", ")}, so they can't be trusted`);
    const listed = await this.github.pages(reader, `/repos/${repo}/commits/${sha}/check-runs?per_page=100`, { key: "check_runs", maxPages: MAX_PAGES });
    if (!listed.complete) throw new Refused(`${sha.slice(0, 12)} has more check runs than the broker reads; merge it by hand`);
    const latest = new Map<string, JsonObject>();
    for (const run of listed.items) {
      const key = `${int(object(run["app"])["id"]) ?? 0}\0${string(run["name"])}`;
      const known = latest.get(key);
      if (known === undefined || (int(run["id"]) ?? 0) > (int(known["id"]) ?? 0)) latest.set(key, run);
    }
    const short = sha.slice(0, 12);
    const runs = [...latest.values()];
    const failing = runs.filter((run) => string(run["status"]) === "completed" && FAILING.has(string(run["conclusion"])));
    if (failing.length > 0) throw new Refused(`checks failed at ${short}: ${names(failing)}`);
    const running = runs.filter((run) => string(run["status"]) !== "completed");
    if (running.length > 0) throw new Refused(`checks are still running at ${short}: ${names(running)}`);
    const missing = required.filter((check) => {
      const run = latest.get(`${String(check.appId)}\0${check.name}`);
      return run === undefined || string(run["conclusion"]) !== "success";
    }).map((check) => check.name);
    if (missing.length > 0) throw new Refused(`required checks aren't green at ${short}: ${missing.join(", ")}`);
  }

  recordPush(repo: string, sha: string): void {
    this.state.recordPush(repo, sha);
    this.state.save();
  }
}
