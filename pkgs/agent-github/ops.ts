import { granted, readPermissions, role } from "./apps.ts";
import type { Op, Permissions } from "./apps.ts";
import { hasRepo } from "./config.ts";
import type { BotConfig, Config } from "./config.ts";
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
const VISIBILITY_TTL = 3600_000;
const MAX_FILES = 10;
const MAX_FILE = 8 * 1024 * 1024;
const EVIDENCE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(png|jpe?g|gif|webp|mp4|webm|txt|log|json)$/;
const TEXT_FILE = /\.(txt|log|json)$/;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/;
const FAILING = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);
const PASSING = new Set(["success", "neutral", "skipped"]);

export class Operations {
  private readonly config: Config;
  private readonly github: GitHub;
  private readonly inbox: Inbox;
  private readonly state: State;
  private readonly log: Log;
  private readonly readTokens = new Map<string, { bot: string; token: string; expires: number }>();
  private readonly visibility = new Map<string, { private: boolean; defaultBranch: string; id: number; at: number }>();

  constructor(config: Config, github: GitHub, inbox: Inbox, state: State, log: Log) {
    this.config = config;
    this.github = github;
    this.inbox = inbox;
    this.state = state;
    this.log = log;
  }

  async handle(botName: string, request: JsonObject): Promise<JsonObject> {
    const bot = this.config.bots[botName];
    if (bot === undefined) throw new Refused(`${botName} has no GitHub App configured`);
    const op = string(request["op"]);
    switch (op) {
      case "whoami":
        return {
          ok: true, bot: bot.bot, slug: bot.slug, configured: bot.appId !== undefined && bot.installationId !== undefined,
          repos: bot.repos, ops: role(bot.bot)?.ops ?? [], check: role(bot.bot)?.check ?? null,
        };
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
      default: throw new Refused(`unknown op ${JSON.stringify(op).slice(0, 40)}`);
    }
  }

  private repo(bot: BotConfig, request: JsonObject): string {
    const repo = requireString(request, "repo", REPO, "repo (owner/name)");
    const canonical = hasRepo(bot, repo);
    if (canonical === undefined) throw new Refused(`${repo} isn't one of ${bot.bot}'s repositories (agentBroker.github.bots.${bot.bot}.repos)`);
    return canonical;
  }

  private async info(repo: string, token?: string) {
    const cached = this.visibility.get(repo.toLowerCase());
    if (cached !== undefined && Date.now() - cached.at < VISIBILITY_TTL) return cached;
    const body = object(await this.github.call(token ?? await this.inbox.token(repo), "GET", `/repos/${repo}`));
    const info = {
      private: body["private"] !== false, defaultBranch: string(body["default_branch"]) || "main", id: int(body["id"]) ?? 0, at: Date.now(),
    };
    this.visibility.set(repo.toLowerCase(), info);
    return info;
  }

  private async outgoing(repo: string, texts: readonly string[]): Promise<void> {
    if (!(await this.info(repo)).private) policy.publicSafe(texts);
    await policy.scan(texts);
  }

  private async token(bot: BotConfig, repo: string, permissions: Permissions): Promise<string> {
    for (const [permission, level] of Object.entries(permissions)) {
      if (!granted(bot.bot, permission, level)) throw new Refused(`${bot.slug} has no ${permission}: ${level}`);
    }
    return this.github.cachedToken(bot, repo, permissions);
  }

  private reader(repo: string): Promise<string> {
    return this.inbox.token(repo);
  }

  private done(bot: BotConfig, op: Op | string, fields: JsonObject): JsonObject {
    this.log({ event: "served", bot: bot.bot, op, ...Object.fromEntries(Object.entries(fields).filter(([key]) => ["repo", "number", "sha"].includes(key))) });
    return { ok: true, ...fields };
  }

  private async readToken(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const repo = this.repo(bot, request);
    const now = Date.now();
    for (const [key, entry] of this.readTokens) if (entry.expires <= now) this.readTokens.delete(key);
    if ([...this.readTokens.values()].filter((entry) => entry.bot === bot.bot).length >= READ_TOKEN_LIMIT) {
      throw new Refused("too many read tokens are outstanding; finish the running ghbot gh commands first");
    }
    const { token, expires } = await this.github.mint(bot, repo, readPermissions(bot.bot));
    const expiry = Date.parse(expires);
    this.readTokens.set(fingerprint(token), { bot: bot.bot, token, expires: Number.isFinite(expiry) ? expiry : now + 3600_000 });
    return this.done(bot, "read-token", { repo, token, expires });
  }

  private async revoke(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const key = fingerprint(requireString(request, "token"));
    const entry = this.readTokens.get(key);
    if (entry === undefined || entry.bot !== bot.bot) throw new Refused("that token wasn't minted for this bot, or has expired");
    this.readTokens.delete(key);
    await this.github.revoke(entry.token);
    return { ok: true };
  }

  private async read(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const repo = this.repo(bot, request);
    return { ok: true, thread: await this.inbox.read(repo, requireNumber(request, "number")) };
  }

  private async inboxOp(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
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
    const reader = await this.reader(repo);
    for (let page = 1; page <= 10; page++) {
      const issues = objects(await this.github.call(reader, "GET", `/repos/${repo}/issues?state=all&per_page=100&page=${page}`));
      const found = issues.find((issue) => string(issue["body"]).includes(marker)
        && this.inbox.classifyRest(issue["user"]).level === "bot");
      if (found !== undefined) {
        const number = int(found["number"]) ?? 0;
        this.state.setIssue(repo, item, number);
        this.state.save();
        return this.done(bot, "issue-ensure", { repo, number, created: false, url: string(found["html_url"]) });
      }
      if (issues.length < 100) break;
    }
    await this.outgoing(repo, [title, text]);
    const token = await this.token(bot, repo, { issues: "write" });
    const created = object(await this.github.call(token, "POST", `/repos/${repo}/issues`, {
      title, body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}\n${marker}`, ...(labels.length > 0 ? { labels } : {}),
    }));
    const number = int(created["number"]) ?? 0;
    this.state.setIssue(repo, item, number);
    this.state.save();
    return this.done(bot, "issue-ensure", { repo, number, created: true, url: string(created["html_url"]) });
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
    const token = await this.token(bot, repo, permissions);
    const created = object(await this.github.call(token, "POST", `/repos/${repo}/issues/${number}/comments`, {
      body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}`,
    }));
    return this.done(bot, "comment", { repo, number, url: string(created["html_url"]) });
  }

  private async issueClose(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "issue-close");
    const repo = this.repo(bot, request);
    const number = requireNumber(request, "number");
    const issue = await this.thread(repo, number);
    if (isObject(issue["pull_request"])) throw new Refused(`#${number} is a pull request; merging closes it`);
    const reason = request["reason"] === "not_planned" ? "not_planned" : "completed";
    const token = await this.token(bot, repo, { issues: "write" });
    if (request["body"] !== undefined) {
      const text = policy.body(request["body"]);
      await this.outgoing(repo, [text]);
      await this.github.call(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, undefined)}` });
    }
    await this.github.call(token, "PATCH", `/repos/${repo}/issues/${number}`, { state: "closed", state_reason: reason });
    return this.done(bot, "issue-close", { repo, number });
  }

  private async prOpen(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "pr-open");
    const repo = this.repo(bot, request);
    const head = requireString(request, "head", BRANCH, "head (a branch name)");
    const issue = requireNumber(request, "issue");
    const item = optionalString(request, "item", ITEM);
    const title = policy.title(request["title"]);
    let text = policy.body(request["body"]);
    const { defaultBranch } = await this.info(repo);
    const base = optionalString(request, "base", BRANCH) ?? defaultBranch;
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
    const token = await this.token(bot, repo, { pull_requests: "write", contents: "read" });
    const created = object(await this.github.call(token, "POST", `/repos/${repo}/pulls`, {
      title, head, base, body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}`, maintainer_can_modify: false,
    }));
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
    const token = await this.token(bot, repo, { pull_requests: "write" });
    const created = object(await this.github.call(token, "POST", `/repos/${repo}/pulls/${number}/reviews`, {
      commit_id: sha, event, body: text === "" ? text : `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, undefined)}`,
      ...(comments.length > 0 ? { comments } : {}),
    }));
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
    const token = await this.token(bot, repo, { checks: "write" });
    const created = object(await this.github.call(token, "POST", `/repos/${repo}/check-runs`, {
      name, head_sha: sha, status: "completed", conclusion, output: { title, summary },
    }));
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
    const decoded = files.map((file) => {
      const name = string(file["name"]);
      if (!EVIDENCE_FILE.test(name)) throw new Refused(`${JSON.stringify(name.slice(0, 80))} isn't an evidence file name (png, jpg, gif, webp, mp4, webm, txt, log or json)`);
      const data = Buffer.from(string(file["data"]), "base64");
      if (data.length === 0 || data.length > MAX_FILE) throw new Refused(`${name} must be between 1 byte and ${MAX_FILE >> 20} MiB`);
      return { name, data };
    });
    await policy.scan(decoded.filter((file) => TEXT_FILE.test(file.name)).map((file) => file.data.toString("utf8")));
    const token = await this.token(writer, target.repo, { contents: "write" });
    const info = await this.info(target.repo, token);
    if (!info.private) throw new Refused(`${target.repo} is public; evidence only goes to a private repository`);
    const stamp = new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const links: JsonObject[] = [];
    for (const file of decoded) {
      const path = `${repo.replace("/", "-")}/${number}/${bot.bot}/${stamp}-${file.name}`;
      const reply = object(await this.github.call(token, "PUT", `/repos/${target.repo}/contents/${path}`, {
        message: `Evidence from ${role(bot.bot)?.name ?? bot.bot} for ${repo}#${number}`, content: file.data.toString("base64"),
      }));
      const commit = string(object(reply["commit"])["sha"]);
      const url = `${this.config.gitBase}/${target.repo}/blob/${commit}/${path}?raw=true`;
      links.push({ name: file.name, url, markdown: IMAGE_FILE.test(file.name) ? `![${file.name}](${url})` : `[${file.name}](${url})` });
    }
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
    if (int(object(head["repo"])["id"]) !== int(object(object(pull["base"])["repo"])["id"])) throw new Refused("fork pull requests are never merged by a bot");

    const reader = await this.reader(repo);
    const reviews: JsonObject[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = objects(await this.github.call(reader, "GET", `/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`));
      reviews.push(...batch);
      if (batch.length < 100) break;
    }
    const decisive = reviews.filter((review) => {
      const user = object(review["user"]);
      return int(user["id"]) === owner && string(user["type"]) === "User"
        && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(string(review["state"]));
    });
    const last = decisive.at(-1);
    if (last === undefined || string(last["state"]) !== "APPROVED" || string(last["commit_id"]) !== sha) {
      throw new Refused(`the owner hasn't approved #${number} at ${sha.slice(0, 12)}; their latest review decides, and it must be an approval of that exact commit`);
    }

    const runs = objects(object(await this.github.call(reader, "GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`))["check_runs"]);
    const blocking = runs.filter((run) => FAILING.has(string(run["conclusion"]))).map((run) => string(run["name"]));
    if (blocking.length > 0) throw new Refused(`checks failed at ${sha.slice(0, 12)}: ${[...new Set(blocking)].join(", ")}`);
    const missing = this.config.requiredChecks.filter((name) =>
      !runs.some((run) => string(run["name"]) === name && string(run["status"]) === "completed" && PASSING.has(string(run["conclusion"]))));
    if (missing.length > 0) throw new Refused(`required checks aren't green at ${sha.slice(0, 12)}: ${missing.join(", ")}`);

    const token = await this.token(bot, repo, { contents: "write", pull_requests: "write" });
    let merged: JsonObject;
    try {
      merged = object(await this.github.call(token, "PUT", `/repos/${repo}/pulls/${number}/merge`, { sha, merge_method: "rebase" }));
    } catch (error) {
      if (error instanceof HttpError && [405, 409, 422].includes(error.status)) throw new Refused(`GitHub refused the merge: ${error.detail || error.status}`);
      throw error;
    }
    return this.done(bot, "merge", { repo, number, sha, merged: string(merged["sha"]) });
  }

  recordPush(repo: string, sha: string): void {
    this.state.recordPush(repo, sha);
    this.state.save();
  }
}
