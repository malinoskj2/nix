import { granted, readPermissions, role } from "./apps.ts";
import type { Permissions } from "./apps.ts";
import { validBranch } from "./push/push.ts";
import { checkApp, hasRepo } from "./config.ts";
import type { BotConfig, Config } from "./config.ts";
import { flowStatus, requireFlow } from "./flow.ts";
import { fingerprint, HttpError } from "./github.ts";
import { digest, issueView, parseSnapshot, STATUS_LABELS } from "./item-sync.ts";
import type { IssueView } from "./item-sync.ts";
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
export const WRITES: ReadonlySet<string> = new Set(["issue-ensure", "issue-link", "issue-sync", "issue-scrub", "comment", "issue-close", "pr-open", "review", "check", "evidence", "merge", "pr-close"]);
export const READS: ReadonlySet<string> = new Set(["whoami", "status", "snapshot", "read-token", "revoke", "read", "inbox", "sync", "issue-links"]);

const ITEM_NUMBER = /^[1-9]\d{0,9}$/;
const MAX_SCRUB = 50;
const OWNER_HEADINGS = ["Owner comment:**", "Owner decision:**"];
const MIRRORED_HEADINGS = [...OWNER_HEADINGS, "Status:**", "Comment from the agent:**", "Comment from Orca:**", "Asked the owner:**"];
const LABEL_COLOR = "8a63d2";

function itemMarker(item: string): string {
  return `<!-- orca-item: ${item} -->`;
}

interface IssueChange {
  readonly edit: JsonObject;
  readonly add: string | undefined;
  readonly remove: string[];
  readonly close: boolean;
}

// What differs between the live issue and the item; with no issue yet, creating it sets title, body and label.
function issueChange(live: JsonObject | undefined, view: IssueView, title: string, body: string): IssueChange {
  const labels = new Set(objects(live?.["labels"]).map((label) => string(label["name"])));
  const state = string(live?.["state"]);
  const edit: JsonObject = {};
  if (live !== undefined && string(live["title"]) !== title) edit["title"] = title;
  if (live !== undefined && string(live["body"]) !== body) edit["body"] = body;
  if (live !== undefined && view.state === "open" && state !== "open") Object.assign(edit, { state: "open", state_reason: "reopened" });
  return {
    edit,
    add: view.label !== undefined && !labels.has(view.label) ? view.label : undefined,
    remove: Object.values(STATUS_LABELS).filter((label) => label !== view.label && labels.has(label)),
    close: view.state === "closed" && (live === undefined || state !== "closed" || string(live["state_reason"]) !== view.reason),
  };
}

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
  private readonly labels = new Set<string>();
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
      case "snapshot": return this.snapshot(bot, request);
      case "inbox": return this.inboxOp(bot, request);
      case "sync": return this.sync(bot, request);
      case "issue-ensure": return this.issueEnsure(bot, request);
      case "issue-link": return this.issueLink(bot, request);
      case "issue-links": return this.issueLinks(bot);
      case "issue-sync": return this.mirrorItem(bot, request);
      case "issue-scrub": return this.issueScrub(bot, request);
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

  private get owner(): policy.Owner {
    return { names: this.config.ownerNames, ...(this.config.ownerUserId === undefined ? {} : { userId: this.config.ownerUserId }) };
  }

  // Every text a write sends goes through both checks first, private repository or not: nothing that
  // identifies the owner or the host, and nothing Betterleaks flags with the push gate's config.
  private async outgoing(texts: readonly string[]): Promise<void> {
    policy.publicSafe(texts, this.owner);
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

  private async snapshot(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    const repo = this.repo(bot, request);
    const raw = array(request["numbers"]);
    if (raw.length < 1 || raw.length > 50) throw new Refused("snapshot needs 1 to 50 numbers");
    const numbers = [...new Set(raw.map((value) => requireNumber({ number: value }, "number")))];
    if (numbers.some((number) => number > 2_147_483_647)) throw new Refused("number exceeds GraphQL Int");
    const fields = numbers.map((number) => `t${number}: issueOrPullRequest(number: ${number}) {
      __typename
      ... on Issue { number issueState: state }
      ... on PullRequest { number pullState: state headRefOid }
    }`);
    const query = `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { ${fields.join("\n")} }
    }`;
    const [owner, name] = repo.split("/");
    const token = await this.github.cachedReadToken(bot, repo, readPermissions(bot.bot));
    const data = await this.github.graphql(token, query, { owner, name });
    const repository = object(data["repository"]);
    const threads = numbers.map((number) => {
      const node = object(repository[`t${number}`]);
      if (node["number"] !== number) throw new Refused(`missing or mismatched ${repo}#${number}`);
      if (node["__typename"] === "Issue") {
        return { repo, number, kind: "issue", state: requireString(node, "issueState", /^(?:OPEN|CLOSED)$/) };
      }
      if (node["__typename"] !== "PullRequest") throw new Refused("unexpected thread type");
      const state = requireString(node, "pullState", /^(?:OPEN|CLOSED|MERGED)$/);
      return { repo, number, kind: "pull_request", state, sha: requireString(node, "headRefOid", SHA) };
    });
    return { ok: true, threads };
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
    if (ITEM_NUMBER.test(item) && this.state.linkedRepo(item) === undefined) this.state.link(item, repo);
    const known = await this.knownIssue(repo, item);
    if (known !== undefined) {
      this.state.save();
      return this.done(bot, "issue-ensure", { repo, number: known.number, created: false, ...(known.url === "" ? {} : { url: known.url }) });
    }
    await this.outgoing([title, text]);
    const created = object(await this.write(bot, repo, { issues: "write" }, async (token) => this.github.call(token, "POST", `/repos/${repo}/issues`, {
      title, body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, item)}\n${itemMarker(item)}`, ...(labels.length > 0 ? { labels } : {}),
    })));
    const number = int(created["number"]) ?? 0;
    this.state.setIssue(repo, item, number);
    this.state.save();
    return this.done(bot, "issue-ensure", { repo, number, created: true, url: string(created["html_url"]) });
  }

  // The broker's map first, then a marked issue a bot wrote, which rebinds the map after it was lost.
  private async knownIssue(repo: string, item: string): Promise<{ number: number; url: string } | undefined> {
    const known = this.state.issue(repo, item);
    if (known !== undefined) return { number: known, url: "" };
    const found = await this.markedIssue(repo, itemMarker(item));
    if (found === undefined) return undefined;
    const number = int(found["number"]) ?? 0;
    this.state.setIssue(repo, item, number);
    this.state.save();
    return { number, url: string(found["html_url"]) };
  }

  private linkItem(repo: string, item: string): void {
    const linked = this.state.linkedRepo(item);
    if (linked !== undefined && linked.toLowerCase() !== repo.toLowerCase()) {
      throw new Refused(`Orca item ${item} is already linked to ${linked}; an item follows one repository`);
    }
    this.state.link(item, repo);
  }

  private issueLink(bot: BotConfig, request: JsonObject): JsonObject {
    policy.allowed(bot.bot, "issue-link");
    const repo = this.repo(bot, request);
    const item = requireString(request, "item", ITEM_NUMBER, "item (an Orca item number)");
    this.linkItem(repo, item);
    this.state.save();
    return this.done(bot, "issue-link", { repo, item, ...(this.state.issue(repo, item) === undefined ? {} : { number: this.state.issue(repo, item) }) });
  }

  private issueLinks(bot: BotConfig): JsonObject {
    policy.allowed(bot.bot, "issue-sync");
    const repos = new Set(bot.repos.map((repo) => repo.toLowerCase()));
    return { ok: true, links: this.state.links().filter((link) => repos.has(link.repo.toLowerCase())) };
  }

  // Brings item N's issue in line with the snapshot the client read from Orca, one write per field that
  // differs. The issue shows the item's redacted title, task statement and status, and nothing else:
  // the item's comments, the owner's answers and status notes are never posted.
  private async mirrorItem(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "issue-sync");
    const repo = this.repo(bot, request);
    const item = requireString(request, "item", ITEM_NUMBER, "item (an Orca item number)");
    const snapshot = parseSnapshot(request["snapshot"]);
    if (String(snapshot.number) !== item) throw new Refused(`the snapshot is item ${snapshot.number}, not ${item}`);
    this.linkItem(repo, item);
    const view = issueView(snapshot);
    const name = role(bot.bot)?.name ?? bot.bot;
    const title = policy.title(policy.redact(view.title, this.owner));
    const body = `${policy.body(policy.redact(view.body, this.owner))}${policy.footer(name, item)}\n${itemMarker(item)}`;
    const known = await this.knownIssue(repo, item);
    const reader = await this.reader(repo);
    const live = known === undefined ? undefined : object(await this.github.call(reader, "GET", `/repos/${repo}/issues/${known.number}`));
    const change = issueChange(live, view, title, body);
    const newLabel = change.add !== undefined && !(await this.labelExists(reader, repo, change.add)) ? change.add : undefined;
    const count = (live === undefined ? 1 : 0) + (Object.keys(change.edit).length > 0 ? 1 : 0) + (newLabel === undefined ? 0 : 1)
      + (change.add !== undefined && live !== undefined ? 1 : 0) + change.remove.length + (change.close ? 1 : 0);
    const save = () => {
      this.state.setSynced(repo, item, { digest: digest(snapshot) });
      this.state.save();
    };
    if (count === 0) {
      save();
      return this.done(bot, "issue-sync", { repo, number: known?.number ?? 0, created: false, writes: 0 });
    }
    await this.outgoing([title, body]);
    if (count > 1) this.writes.take(bot.bot, count - 1, "GitHub writes");
    const written = await this.write(bot, repo, { issues: "write" }, async (token) => {
      if (newLabel !== undefined) await this.createLabel(token, repo, newLabel);
      let number = known?.number;
      let url = known?.url ?? "";
      if (number === undefined) {
        const created = object(await this.github.call(token, "POST", `/repos/${repo}/issues`, { title, body, ...(change.add === undefined ? {} : { labels: [change.add] }) }));
        number = int(created["number"]) ?? 0;
        url = string(created["html_url"]);
        this.state.setIssue(repo, item, number);
        this.state.save();
      } else if (Object.keys(change.edit).length > 0) {
        await this.github.call(token, "PATCH", `/repos/${repo}/issues/${number}`, change.edit);
      }
      if (change.add !== undefined && live !== undefined) await this.github.call(token, "POST", `/repos/${repo}/issues/${number}/labels`, { labels: [change.add] });
      for (const old of change.remove) await this.github.call(token, "DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(old)}`);
      if (change.close) await this.github.call(token, "PATCH", `/repos/${repo}/issues/${number}`, { state: "closed", state_reason: view.reason });
      return { number, url };
    });
    save();
    return this.done(bot, "issue-sync", {
      repo, number: written.number, created: known === undefined, writes: count, ...(written.url === "" ? {} : { url: written.url }),
    });
  }

  // Deletes the comments an older issue sync mirrored onto the repository's item issues: the owner's
  // comments and decisions, or with `mirrored` every comment that sync wrote. A comment goes only when
  // this bot's own App wrote it (by numeric user ID), on an issue mapped to an item, with that sync's
  // heading and item footer, so no bot can delete anything it didn't post. Without `apply` it only lists.
  private async issueScrub(bot: BotConfig, request: JsonObject): Promise<JsonObject> {
    policy.allowed(bot.bot, "issue-scrub");
    const repo = this.repo(bot, request);
    const apply = request["apply"] === true;
    const headings = request["mirrored"] === true ? MIRRORED_HEADINGS : OWNER_HEADINGS;
    const name = role(bot.bot)?.name ?? bot.bot;
    const reader = await this.reader(repo);
    const found: { number: number; id: number; kind: string }[] = [];
    for (const link of this.state.links().filter((entry) => entry.repo.toLowerCase() === repo.toLowerCase())) {
      const number = this.state.issue(repo, link.item);
      if (number === undefined) continue;
      const footer = policy.footer(name, link.item);
      const listed = await this.github.pages(reader, `/repos/${repo}/issues/${number}/comments?per_page=100`, { maxPages: MAX_PAGES });
      for (const comment of listed.items) {
        const who = this.inbox.classifyRest(comment["user"]);
        const text = string(comment["body"]);
        const kind = headings.find((heading) => text.startsWith(`**${heading}`));
        const id = int(comment["id"]);
        if (who.level !== "bot" || who.bot !== bot.bot || kind === undefined || !text.endsWith(footer) || id === undefined) continue;
        found.push({ number, id, kind });
      }
    }
    const batch = found.slice(0, MAX_SCRUB);
    if (apply && batch.length > 0) {
      if (batch.length > 1) this.writes.take(bot.bot, batch.length - 1, "GitHub writes");
      await this.write(bot, repo, { issues: "write" }, async (token) => {
        for (const comment of batch) await this.github.call(token, "DELETE", `/repos/${repo}/issues/comments/${comment.id}`);
      });
    }
    const result = { repo, applied: apply, comments: batch, remaining: found.length - batch.length };
    return apply ? this.done(bot, "issue-scrub", result) : { ok: true, ...result };
  }

  private async createLabel(token: string, repo: string, name: string): Promise<void> {
    await this.github.call(token, "POST", `/repos/${repo}/labels`, { name, color: LABEL_COLOR, description: "Orca item status, mirrored by Tohru" });
    this.labels.add(`${repo.toLowerCase()}\0${name}`);
  }

  private async labelExists(reader: string, repo: string, name: string): Promise<boolean> {
    const key = `${repo.toLowerCase()}\0${name}`;
    if (this.labels.has(key)) return true;
    try {
      await this.github.call(reader, "GET", `/repos/${repo}/labels/${encodeURIComponent(name)}`);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return false;
      throw error;
    }
    this.labels.add(key);
    return true;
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
    // GitHub authorises a comment by what it's on: pull_requests for a pull request, issues for an issue.
    const permissions: Permissions = pull ? { pull_requests: "write" } : { issues: "write" };
    if (!pull && !granted(bot.bot, "issues", "write")) throw new Refused(`${bot.bot} comments only on pull requests`);
    if (pull && !granted(bot.bot, "pull_requests", "write")) throw new Refused(`${bot.bot} comments only on issues`);
    await this.outgoing([text]);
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
    if (text !== undefined) await this.outgoing([text]);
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
    await this.outgoing([title, text]);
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
    await this.outgoing([text, ...comments.flatMap((comment) => [comment.path, comment.body])]);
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
    await this.outgoing([title, summary]);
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
    const sha = requireString(request, "sha", SHA, "sha (the PR's full head commit)");
    const pull = await this.pull(repo, number);
    if (string(pull["state"]) !== "open") throw new Refused(`#${number} isn't open`);
    if (pull["draft"] === true) throw new Refused(`#${number} is a draft`);
    const head = object(pull["head"]);
    if (string(head["sha"]) !== sha) throw new Refused(`#${number}'s head is ${string(head["sha"]).slice(0, 12)}, not ${sha.slice(0, 12)}`);
    const headRepo = int(object(head["repo"])["id"]);
    const baseRepo = int(object(object(pull["base"])["repo"])["id"]);
    if (headRepo === undefined || baseRepo === undefined || headRepo !== baseRepo) throw new Refused("fork pull requests are never merged by a bot");

    const reader = await this.reader(repo);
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
    if (text !== undefined) await this.outgoing([text]);
    await this.write(bot, repo, { pull_requests: "write" }, async (token) => {
      if (text !== undefined) {
        await this.github.call(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body: `${text}${policy.footer(role(bot.bot)?.name ?? bot.bot, undefined)}` });
      }
      await this.github.call(token, "PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
    });
    return this.done(bot, "pr-close", { repo, number });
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
