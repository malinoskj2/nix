import { readPermissions } from "./apps.ts";
import type { Config } from "./config.ts";
import type { GitHub } from "./github.ts";
import { int, isObject, object, objects, Refused, string } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import type { Event, RepoCursor, State } from "./state.ts";
import {
  actor, addressed, classify, contentOf, GO_LABEL, isFork, judge, labels, ownerAuthorized, titleTrusted, UNTRUSTED,
} from "./trust.ts";
import type { Allowlist, Who } from "./trust.ts";

const MAX_PAGES = 10;
const MIN_SYNC_GAP = 60_000;
const GITHUB_ACTIONS_APP = 15368;

const ACTOR = "__typename login ... on User { databaseId } ... on Bot { databaseId }";
const EDITS = `author { ${ACTOR} } editor { ${ACTOR} } userContentEdits(first: 50) { nodes { editor { ${ACTOR} } } }`;
const THREAD = `number title body url state createdAt ${EDITS} labels(first: 50) { nodes { name } }
  timelineItems(last: 100, itemTypes: [LABELED_EVENT, UNLABELED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename
    ... on LabeledEvent { actor { ${ACTOR} } label { name } }
    ... on UnlabeledEvent { actor { ${ACTOR} } label { name } }
    ... on RenamedTitleEvent { actor { ${ACTOR} } } } }`;
const PULL = `merged headRefName headRefOid isCrossRepository headRepository { databaseId } baseRepository { databaseId }`;

const NODES = `query($ids: [ID!]!) { nodes(ids: $ids) { __typename id
  ... on Issue { ${THREAD} }
  ... on PullRequest { ${THREAD} ${PULL} }
  ... on IssueComment { body url createdAt ${EDITS} }
  ... on PullRequestReview { state body url submittedAt commit { oid } ${EDITS} }
  ... on PullRequestReviewComment { body url path line createdAt ${EDITS} } } }`;

const READ = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  issueOrPullRequest(number: $number) { __typename
    ... on Issue { ${THREAD} comments(last: 50) { nodes { body url createdAt ${EDITS} } } }
    ... on PullRequest { ${THREAD} ${PULL} comments(last: 50) { nodes { body url createdAt ${EDITS} } }
      reviews(last: 30) { nodes { state body url submittedAt commit { oid } ${EDITS}
        comments(first: 50) { nodes { body path line url ${EDITS} } } } } } } } }`;

export function allowlist(config: Config): Allowlist {
  return {
    ...(config.ownerUserId === undefined ? {} : { ownerUserId: config.ownerUserId }),
    apps: Object.values(config.bots).map((bot) => ({
      bot: bot.bot,
      ...(bot.appId === undefined ? {} : { appId: bot.appId }),
      ...(bot.botUserId === undefined ? {} : { botUserId: bot.botUserId }),
    })),
  };
}

export function label(who: Who): string {
  return who.level === "bot" ? `bot:${who.bot}` : who.level;
}

function viaApp(rest: JsonObject): number | undefined {
  return int(object(rest["performed_via_github_app"])["id"]);
}

function numberFrom(url: unknown): number | undefined {
  const match = /\/(?:issues|pulls)\/(\d+)$/.exec(string(url));
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

interface Change {
  readonly kind: "thread" | "comment" | "review" | "review-comment";
  readonly rest: JsonObject;
  readonly number: number;
}

export class Inbox {
  private readonly config: Config;
  private readonly github: GitHub;
  private readonly state: State;
  private readonly log: Log;
  private readonly allow: Allowlist;
  private readonly running = new Map<string, Promise<number>>();

  constructor(config: Config, github: GitHub, state: State, log: Log) {
    this.config = config;
    this.github = github;
    this.state = state;
    this.log = log;
    this.allow = allowlist(config);
  }

  repos(): string[] {
    const all = new Map<string, string>();
    for (const bot of Object.values(this.config.bots)) for (const repo of bot.repos) all.set(repo.toLowerCase(), repo);
    return [...all.values()];
  }

  private reader(repo: string) {
    const bots = Object.values(this.config.bots)
      .filter((bot) => bot.appId !== undefined && bot.repos.some((entry) => entry.toLowerCase() === repo.toLowerCase()))
      .sort((a, b) => Number(b.bot === "tohru") - Number(a.bot === "tohru"));
    const bot = bots[0];
    if (bot === undefined) throw new Refused(`no configured App covers ${repo}`);
    return bot;
  }

  async token(repo: string): Promise<string> {
    const bot = this.reader(repo);
    return this.github.cachedToken(bot, repo, readPermissions(bot.bot));
  }

  async pollAll(force = false): Promise<number> {
    let total = 0;
    for (const repo of this.repos()) {
      try {
        total += await this.poll(repo, force);
      } catch (error) {
        this.log({ event: "poll-failed", repo, error: error instanceof Error ? error.message.slice(0, 300) : "error" });
      }
    }
    return total;
  }

  async poll(repo: string, force = false): Promise<number> {
    const key = repo.toLowerCase();
    const cursor = this.state.cursor(repo);
    if (!force && cursor.lastPoll !== undefined && Date.now() - cursor.lastPoll < MIN_SYNC_GAP) return 0;
    const pending = this.running.get(key);
    if (pending !== undefined) return pending;
    const run = this.pollOnce(repo).finally(() => { this.running.delete(key); });
    this.running.set(key, run);
    return run;
  }

  private async list(token: string, cursor: RepoCursor, path: string, etagKey: string): Promise<JsonObject[] | undefined> {
    const first = await this.github.request("GET", path, {
      auth: `token ${token}`,
      ...(cursor.etags[etagKey] === undefined ? {} : { etag: cursor.etags[etagKey] }),
    });
    if (first.status === 304) return undefined;
    if (first.etag !== undefined) cursor.etags[etagKey] = first.etag;
    const items = objects(first.body);
    let next = first.next;
    for (let page = 1; next !== undefined && page < MAX_PAGES; page++) {
      const reply = await this.github.request("GET", next, { auth: `token ${token}` });
      items.push(...objects(reply.body));
      next = reply.next;
    }
    return items;
  }

  private async pollOnce(repo: string): Promise<number> {
    const token = await this.token(repo);
    const cursor = this.state.cursor(repo);
    const started = new Date();
    const since = cursor.since ?? new Date(started.getTime() - Math.max(this.config.pollInterval, 3600) * 1000).toISOString();
    const query = `since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100`;
    const changes: Change[] = [];
    const threads = await this.list(token, cursor, `/repos/${repo}/issues?state=all&${query}`, "issues") ?? [];
    for (const rest of threads) {
      const number = int(rest["number"]);
      if (number !== undefined) changes.push({ kind: "thread", rest, number });
    }
    for (const rest of await this.list(token, cursor, `/repos/${repo}/issues/comments?${query}`, "comments") ?? []) {
      const number = numberFrom(rest["issue_url"]);
      if (number !== undefined) changes.push({ kind: "comment", rest, number });
    }
    for (const rest of await this.list(token, cursor, `/repos/${repo}/pulls/comments?${query}`, "reviewComments") ?? []) {
      const number = numberFrom(rest["pull_request_url"]);
      if (number !== undefined) changes.push({ kind: "review-comment", rest, number });
    }
    const pulls = threads.filter((rest) => isObject(rest["pull_request"]));
    for (const pull of pulls) {
      const number = int(pull["number"]) ?? 0;
      const reviews = objects(await this.github.call(token, "GET", `/repos/${repo}/pulls/${number}/reviews?per_page=100`));
      for (const rest of reviews) {
        if (string(rest["submitted_at"]) >= since) changes.push({ kind: "review", rest, number });
      }
    }

    const nodes = await this.verify(token, changes.map((change) => string(change.rest["node_id"])).filter(Boolean));
    let queued = 0;
    for (const change of changes) {
      const node = nodes.get(string(change.rest["node_id"]));
      if (node === undefined) continue;
      for (const [bots, event] of this.events(repo, change, node, since)) {
        if (bots.length > 0 && this.state.enqueue(bots, event)) queued++;
      }
    }
    queued += await this.checks(repo, token);

    const newest = changes.map((change) => string(change.rest["updated_at"]) || string(change.rest["submitted_at"])).sort().at(-1);
    if (newest !== undefined && newest > since) cursor.since = newest;
    else cursor.since ??= since;
    cursor.lastPoll = started.getTime();
    this.state.save();
    this.log({ event: "polled", repo, changes: changes.length, queued });
    return queued;
  }

  private async verify(token: string, ids: readonly string[]): Promise<Map<string, JsonObject>> {
    const result = new Map<string, JsonObject>();
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += 50) {
      const data = await this.github.graphql(token, NODES, { ids: unique.slice(start, start + 50) });
      for (const node of objects(data["nodes"])) result.set(string(node["id"]), node);
    }
    return result;
  }

  private route(repo: string, who: Who, text: string): string[] {
    const bots = new Set<string>();
    if (who.level === "owner") {
      bots.add("tohru");
      for (const bot of addressed(text)) bots.add(bot);
    } else if (who.level === "bot" && who.bot !== "tohru") {
      bots.add("tohru");
    }
    if (who.level === "bot") bots.delete(who.bot);
    return [...bots].filter((bot) => this.config.bots[bot]?.repos.some((entry) => entry.toLowerCase() === repo.toLowerCase()) ?? false);
  }

  private events(repo: string, change: Change, node: JsonObject, since: string): [string[], Event][] {
    const rest = change.rest;
    const base = { repo, number: change.number, url: string(node["url"]) };
    const at = string(rest["updated_at"]) || string(rest["submitted_at"]);
    const who = judge(contentOf(node, viaApp(rest)), this.allow);
    const text = string(node["body"]);
    if (change.kind === "thread") {
      const pull = node["__typename"] === "PullRequest";
      const fork = pull && isFork(node);
      const out: [string[], Event][] = [];
      if (ownerAuthorized(node, this.allow) && who.level === "untrusted") {
        const event: Event = {
          id: `go:${string(node["id"])}`, kind: "authorized", at, ...base, actor: "owner",
          instruction: `The owner added ${GO_LABEL}; work on this ${pull ? "pull request" : "issue"} is authorised.`,
          title: string(node["title"]), titleTrust: "untrusted", text, textTrust: "untrusted", fork,
        };
        out.push([this.route(repo, { level: "owner" }, ""), event]);
      }
      if (fork || who.level === "untrusted") return out;
      const opened = string(node["createdAt"]) >= since;
      const closed = string(rest["closed_at"]) >= since && string(node["state"]) !== "OPEN";
      if (!opened && !closed) return out;
      const kind = `${pull ? "pr" : "issue"}-${opened ? "opened" : node["merged"] === true ? "merged" : "closed"}`;
      const event: Event = {
        id: `${kind}:${string(node["id"])}`, kind, at, ...base, actor: label(who),
        title: string(node["title"]), titleTrust: label(titleTrusted(node, this.allow, who)),
        text: opened ? text : "", textTrust: label(who), labels: labels(node),
        ...(pull ? {
          sha: string(node["headRefOid"]), branch: string(node["headRefName"]),
          headVerified: this.state.pushed(repo, string(node["headRefOid"])),
        } : {}),
      };
      out.push([this.route(repo, who, opened ? text : ""), event]);
      return out;
    }
    if (who.level === "untrusted") return [];
    if (change.kind === "review-comment" && who.level === "bot") return [];
    const extra: JsonObject = change.kind === "review"
      ? { state: string(node["state"]), sha: string(object(node["commit"])["oid"]) }
      : change.kind === "review-comment" ? { path: string(node["path"]), line: int(node["line"]) ?? null } : {};
    const kind = change.kind === "comment" && string(node["createdAt"]) < since ? "comment-edited" : change.kind;
    const event: Event = {
      id: `${kind}:${string(node["id"])}:${at}`, kind, at, ...base, actor: label(who), text, textTrust: label(who), ...extra,
    };
    return [[this.route(repo, who, text), event]];
  }

  // Check runs finishing don't touch a pull request's updated_at, so every open head is read.
  private async checks(repo: string, token: string): Promise<number> {
    let queued = 0;
    for (const pull of objects(await this.github.call(token, "GET", `/repos/${repo}/pulls?state=open&per_page=100`))) {
      queued += await this.headChecks(repo, token, int(pull["number"]) ?? 0, string(object(pull["head"])["sha"]));
    }
    return queued;
  }

  private async headChecks(repo: string, token: string, number: number, sha: string): Promise<number> {
    if (!/^[0-9a-f]{40}$/.test(sha)) return 0;
    const runs = objects(object(await this.github.call(token, "GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`))["check_runs"]);
    let queued = 0;
    for (const run of runs) {
      if (string(run["status"]) !== "completed") continue;
      const appId = int(object(run["app"])["id"]);
      const ours = Object.values(this.config.bots).find((bot) => bot.appId !== undefined && bot.appId === appId);
      const name = string(run["name"]);
      if (ours === undefined && !(appId === GITHUB_ACTIONS_APP && this.config.requiredChecks.includes(name))) continue;
      const event: Event = {
        id: `check:${String(int(run["id"]) ?? 0)}:${string(run["conclusion"])}`, kind: "check",
        at: string(run["completed_at"]), repo, number, url: string(run["html_url"]), sha,
        actor: ours === undefined ? "ci" : `bot:${ours.bot}`, check: name, conclusion: string(run["conclusion"]),
      };
      if (ours?.bot !== "tohru" && this.state.enqueue(["tohru"].filter((bot) => this.config.bots[bot] !== undefined), event)) queued++;
    }
    return queued;
  }

  async read(repo: string, number: number): Promise<JsonObject> {
    const token = await this.token(repo);
    const [owner, name] = repo.split("/");
    const data = await this.github.graphql(token, READ, { owner, name, number });
    const node = object(object(data["repository"])["issueOrPullRequest"]);
    if (node["__typename"] === undefined) throw new Refused(`${repo}#${number} doesn't exist`);
    const pull = node["__typename"] === "PullRequest";
    const who = judge(contentOf(node), this.allow);
    const authorized = ownerAuthorized(node, this.allow);
    const entry = (item: JsonObject, extra: JsonObject = {}) => {
      const trust = label(judge(contentOf(item), this.allow));
      return { actor: trust, login: actor(item["author"])?.login ?? "", url: string(item["url"]), text: string(item["body"]), ...extra };
    };
    return {
      repo, number, kind: pull ? "pull_request" : "issue", url: string(node["url"]), state: string(node["state"]),
      actor: label(who), login: actor(node["author"])?.login ?? "",
      title: string(node["title"]), titleTrust: label(titleTrusted(node, this.allow, who)),
      text: string(node["body"]), labels: labels(node), authorized,
      ...(pull ? {
        fork: isFork(node), sha: string(node["headRefOid"]), branch: string(node["headRefName"]),
        headVerified: this.state.pushed(repo, string(node["headRefOid"])),
      } : {}),
      comments: objects(object(node["comments"])["nodes"]).map((item) => entry(item)),
      reviews: objects(object(node["reviews"])["nodes"]).map((item) => entry(item, {
        state: string(item["state"]), sha: string(object(item["commit"])["oid"]),
        notes: objects(object(item["comments"])["nodes"]).map((note) => entry(note, { path: string(note["path"]), line: int(note["line"]) ?? null })),
      })),
    };
  }

  classifyRest(user: unknown): Who {
    const who = actor(user);
    return who === null ? UNTRUSTED : classify(who, this.allow);
  }
}
