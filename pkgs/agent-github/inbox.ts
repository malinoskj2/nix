import { readPermissions } from "./apps.ts";
import { checkApp } from "./config.ts";
import type { Config } from "./config.ts";
import type { GitHub } from "./github.ts";
import { array, int, isObject, object, objects, Refused, SHA, string } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import type { Event, RepoCursor, State } from "./state.ts";
import {
  actor, addressed, classify, contentOf, GO_LABEL, isFork, judge, labels, ownerAuthorized, titleTrusted, UNTRUSTED,
} from "./trust.ts";
import type { Allowlist, Who } from "./trust.ts";

const MAX_PAGES = 10;
const MAX_HISTORY_PAGES = 10;
const MIN_SYNC_GAP = 60_000;

const PAGE = "pageInfo { hasNextPage endCursor }";
const ACTOR = "__typename login ... on User { databaseId } ... on Bot { databaseId }";
const EDIT_NODES = `nodes { editor { ${ACTOR} } }`;
const EDITS = `author { ${ACTOR} } editor { ${ACTOR} } userContentEdits(first: 100) { ${PAGE} ${EDIT_NODES} }`;
const TIMELINE_TYPES = "itemTypes: [LABELED_EVENT, UNLABELED_EVENT, RENAMED_TITLE_EVENT]";
const TIMELINE_NODES = `nodes { __typename
    ... on LabeledEvent { actor { ${ACTOR} } label { name } }
    ... on UnlabeledEvent { actor { ${ACTOR} } label { name } }
    ... on RenamedTitleEvent { actor { ${ACTOR} } } }`;
const THREAD = `number title body url createdAt ${EDITS} labels(first: 100) { ${PAGE} nodes { name } }
  timelineItems(first: 100, ${TIMELINE_TYPES}) { ${PAGE} ${TIMELINE_NODES} }`;
// GraphQL refuses one response name with a different enum type per fragment, so each state has its own.
const ISSUE_STATE = "issueState: state";
const REVIEW_STATE = "reviewState: state";
const PULL = `pullState: state merged headRefName headRefOid isCrossRepository headRepository { databaseId } baseRepository { databaseId }`;

export const QUERIES = {
  nodes: `query($ids: [ID!]!) { nodes(ids: $ids) { __typename id
    ... on Issue { ${ISSUE_STATE} ${THREAD} }
    ... on PullRequest { ${THREAD} ${PULL} }
    ... on IssueComment { body url createdAt ${EDITS} }
    ... on PullRequestReview { ${REVIEW_STATE} body url submittedAt commit { oid } ${EDITS} }
    ... on PullRequestReviewComment { body url path line createdAt ${EDITS} } } }`,
  moreEdits: `query($id: ID!, $after: String!) { node(id: $id) {
    ... on Comment { userContentEdits(first: 100, after: $after) { ${PAGE} ${EDIT_NODES} } } } }`,
  moreTimeline: `query($id: ID!, $after: String!) { node(id: $id) {
    ... on Issue { timelineItems(first: 100, after: $after, ${TIMELINE_TYPES}) { ${PAGE} ${TIMELINE_NODES} } }
    ... on PullRequest { timelineItems(first: 100, after: $after, ${TIMELINE_TYPES}) { ${PAGE} ${TIMELINE_NODES} } } } }`,
  read: `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) { __typename
      ... on Issue { id ${ISSUE_STATE} ${THREAD} comments(last: 50) { totalCount nodes { id body url createdAt ${EDITS} } } }
      ... on PullRequest { id ${THREAD} ${PULL} comments(last: 50) { totalCount nodes { id body url createdAt ${EDITS} } }
        reviews(last: 30) { totalCount nodes { id ${REVIEW_STATE} body url submittedAt commit { oid } ${EDITS}
          comments(first: 50) { totalCount nodes { id body path line url ${EDITS} } } } } } } } }`,
} as const;

function threadState(node: JsonObject): string {
  return string(node["issueState"]) || string(node["pullState"]);
}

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

interface Sync {
  readonly repo: string;
  readonly token: string;
  readonly cursor: RepoCursor;
  readonly since: string;
  readonly staged: Map<string, string>;
}

interface Seen {
  readonly repo: string;
  readonly change: Change;
  readonly node: JsonObject;
  readonly since: string;
  readonly who: Who;
  readonly at: string;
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
    return this.github.cachedReadToken(bot, repo, readPermissions(bot.bot));
  }

  async pollAll(options: { force?: boolean } = {}): Promise<number> {
    let total = 0;
    for (const repo of this.repos()) {
      try {
        total += await this.poll(repo, options);
      } catch (error) {
        this.log({ event: "poll-failed", repo, error: error instanceof Error ? error.message.slice(0, 300) : "error" });
      }
    }
    return total;
  }

  async poll(repo: string, options: { force?: boolean } = {}): Promise<number> {
    const key = repo.toLowerCase();
    const cursor = this.state.cursor(repo);
    if (options.force !== true && cursor.lastPoll !== undefined && Date.now() - cursor.lastPoll < MIN_SYNC_GAP) return 0;
    const pending = this.running.get(key);
    if (pending !== undefined) return pending;
    const run = this.pollOnce(repo).finally(() => { this.running.delete(key); });
    this.running.set(key, run);
    return run;
  }

  private async list(sync: Sync, path: string, etagKey: string): Promise<JsonObject[]> {
    const { token, cursor, staged } = sync;
    const etag = cursor.etags[etagKey];
    const first = await this.github.request("GET", path, { auth: `token ${token}`, ...(etag === undefined ? {} : { etag }) });
    if (first.status === 304) return [];
    if (first.etag !== undefined) staged.set(etagKey, first.etag);
    const items = objects(first.body);
    let next = first.next;
    for (let page = 1; next !== undefined && page < MAX_PAGES; page++) {
      const reply = await this.github.request("GET", next, { auth: `token ${token}` });
      items.push(...objects(reply.body));
      next = reply.next;
    }
    return items;
  }

  private async changes(sync: Sync): Promise<Change[]> {
    const { repo, since } = sync;
    const query = `since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100`;
    const listed: [string, string, Change["kind"], string][] = [
      [`/repos/${repo}/issues?state=all&${query}`, "issues", "thread", "number"],
      [`/repos/${repo}/issues/comments?${query}`, "comments", "comment", "issue_url"],
      [`/repos/${repo}/pulls/comments?${query}`, "reviewComments", "review-comment", "pull_request_url"],
    ];
    const changes: Change[] = [];
    for (const [path, etagKey, kind, key] of listed) {
      for (const rest of await this.list(sync, path, etagKey)) {
        const number = kind === "thread" ? int(rest[key]) : numberFrom(rest[key]);
        if (number !== undefined) changes.push({ kind, rest, number });
      }
    }
    const pulls = changes.filter((change) => change.kind === "thread" && isObject(change.rest["pull_request"]));
    for (const pull of pulls) changes.push(...await this.reviewChanges(sync, pull.number));
    return changes;
  }

  private async reviewChanges({ repo, token, since }: Sync, number: number): Promise<Change[]> {
    const reviews = await this.github.pages(token, `/repos/${repo}/pulls/${number}/reviews?per_page=100`, { maxPages: MAX_PAGES });
    if (!reviews.complete) this.log({ event: "reviews-truncated", repo, number });
    return reviews.items.filter((rest) => string(rest["submitted_at"]) >= since).map((rest) => ({ kind: "review", rest, number }));
  }

  // ETags and the cursor move only after every change was verified and queued, so a failed poll is
  // retried in full instead of answering 304 for events that were never delivered.
  private async pollOnce(repo: string): Promise<number> {
    const token = await this.token(repo);
    const cursor = this.state.cursor(repo);
    const started = new Date();
    const since = cursor.since ?? new Date(started.getTime() - Math.max(this.config.pollInterval, 3600) * 1000).toISOString();
    const staged = new Map<string, string>();
    const changes = await this.changes({ repo, token, cursor, since, staged });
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

    for (const [key, etag] of staged) cursor.etags[key] = etag;
    const newest = changes.map((change) => string(change.rest["updated_at"]) || string(change.rest["submitted_at"]))
      .sort((a, b) => a.localeCompare(b)).at(-1);
    cursor.since = newest !== undefined && newest > since ? newest : since;
    cursor.lastPoll = started.getTime();
    this.state.save();
    this.log({ event: "polled", repo, changes: changes.length, queued });
    return queued;
  }

  private async extend(token: string, node: JsonObject, field: string, query: string): Promise<void> {
    const connection = node[field];
    if (!isObject(connection)) return;
    const nodes = [...array(connection["nodes"])];
    let info = object(connection["pageInfo"]);
    const id = string(node["id"]);
    for (let page = 0; info["hasNextPage"] === true && id !== "" && page < MAX_HISTORY_PAGES; page++) {
      const more = object(object((await this.github.graphql(token, query, { id, after: string(info["endCursor"]) }))["node"])[field]);
      nodes.push(...array(more["nodes"]));
      info = object(more["pageInfo"]);
    }
    node[field] = { ...connection, pageInfo: info, nodes };
  }

  // Fetches the rest of every edit and timeline history GitHub paged; one still cut short at the
  // bound stays marked incomplete, and trust.ts treats it as untrusted.
  private async complete(token: string, node: JsonObject): Promise<void> {
    await this.extend(token, node, "userContentEdits", QUERIES.moreEdits);
    await this.extend(token, node, "timelineItems", QUERIES.moreTimeline);
    for (const key of ["comments", "reviews"]) {
      for (const child of objects(object(node[key])["nodes"])) await this.complete(token, child);
    }
  }

  private async verify(token: string, ids: readonly string[]): Promise<Map<string, JsonObject>> {
    const result = new Map<string, JsonObject>();
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += 50) {
      const data = await this.github.graphql(token, QUERIES.nodes, { ids: unique.slice(start, start + 50) });
      for (const node of objects(data["nodes"])) {
        await this.complete(token, node);
        result.set(string(node["id"]), node);
      }
    }
    return result;
  }

  async trusted(repo: string, ids: readonly string[]): Promise<Map<string, Who>> {
    const nodes = await this.verify(await this.token(repo), ids);
    return new Map([...nodes].map(([id, node]) => [id, judge(contentOf(node), this.allow)]));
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
    const seen: Seen = {
      repo, change, node, since, who: judge(contentOf(node, viaApp(change.rest)), this.allow),
      at: string(change.rest["updated_at"]) || string(change.rest["submitted_at"]),
    };
    return change.kind === "thread" ? this.threadEvents(seen) : this.itemEvents(seen);
  }

  private authorizedEvent({ repo, change, node, at }: Seen, pull: boolean): [string[], Event] {
    const event: Event = {
      id: `go:${string(node["id"])}`, kind: "authorized", at, repo, number: change.number, url: string(node["url"]), actor: "owner",
      instruction: `The owner added ${GO_LABEL}; work on this ${pull ? "pull request" : "issue"} is authorised.`,
      title: string(node["title"]), titleTrust: "untrusted", text: string(node["body"]), textTrust: "untrusted",
    };
    return [this.route(repo, { level: "owner" }, ""), event];
  }

  // Fork pull requests are never work: not even the owner's agent:go queues one.
  private threadEvents(seen: Seen): [string[], Event][] {
    const { repo, change, node, since, who, at } = seen;
    const pull = node["__typename"] === "PullRequest";
    if (pull && isFork(node)) return [];
    if (who.level === "untrusted") return ownerAuthorized(node, this.allow) ? [this.authorizedEvent(seen, pull)] : [];
    const opened = string(node["createdAt"]) >= since;
    const closed = string(change.rest["closed_at"]) >= since && threadState(node) !== "OPEN";
    if (!opened && !closed) return [];
    const outcome = opened ? "opened" : node["merged"] === true ? "merged" : "closed";
    const kind = `${pull ? "pr" : "issue"}-${outcome}`;
    const text = opened ? string(node["body"]) : "";
    const head = string(node["headRefOid"]);
    const event: Event = {
      id: `${kind}:${string(node["id"])}`, kind, at, repo, number: change.number, url: string(node["url"]), actor: label(who),
      title: string(node["title"]), titleTrust: label(titleTrusted(node, this.allow, who)),
      text, textTrust: label(who), labels: labels(node),
      ...(pull ? { sha: head, branch: string(node["headRefName"]), headVerified: this.state.pushed(repo, head) } : {}),
    };
    return [[this.route(repo, who, text), event]];
  }

  private itemEvents({ repo, change, node, since, who, at }: Seen): [string[], Event][] {
    if (who.level === "untrusted" || (change.kind === "review-comment" && who.level === "bot")) return [];
    const text = string(node["body"]);
    const extra: JsonObject = change.kind === "review"
      ? { state: string(node["reviewState"]), sha: string(object(node["commit"])["oid"]) }
      : change.kind === "review-comment" ? { path: string(node["path"]), line: int(node["line"]) ?? null } : {};
    const kind = change.kind === "comment" && string(node["createdAt"]) < since ? "comment-edited" : change.kind;
    const event: Event = {
      id: `${kind}:${string(node["id"])}:${at}`, kind, at, repo, number: change.number, url: string(node["url"]),
      actor: label(who), text, textTrust: label(who), ...extra,
    };
    return [[this.route(repo, who, text), event]];
  }

  // Check runs finishing don't touch a pull request's updated_at, so every open head is read.
  private async checks(repo: string, token: string): Promise<number> {
    let queued = 0;
    const pulls = await this.github.pages(token, `/repos/${repo}/pulls?state=open&per_page=100`, { maxPages: MAX_PAGES });
    for (const pull of pulls.items) {
      queued += await this.headChecks(repo, token, int(pull["number"]) ?? 0, string(object(pull["head"])["sha"]));
    }
    return queued;
  }

  // Only our Apps' checks and required checks from the App bound to them are news; anyone can name a run.
  private checkSource(run: JsonObject): string | undefined {
    const appId = int(object(run["app"])["id"]);
    if (appId === undefined) return undefined;
    const ours = Object.values(this.config.bots).find((bot) => bot.appId === appId);
    if (ours !== undefined) return `bot:${ours.bot}`;
    const name = string(run["name"]);
    return this.config.requiredChecks.some((check) => check.name === name && checkApp(this.config, check) === appId) ? "ci" : undefined;
  }

  private async headChecks(repo: string, token: string, number: number, sha: string): Promise<number> {
    if (!SHA.test(sha)) return 0;
    const runs = await this.github.pages(token, `/repos/${repo}/commits/${sha}/check-runs?per_page=100`, { key: "check_runs", maxPages: MAX_PAGES });
    let queued = 0;
    for (const run of runs.items) {
      const source = this.checkSource(run);
      if (string(run["status"]) !== "completed" || source === undefined || source === "bot:tohru") continue;
      const event: Event = {
        id: `check:${String(int(run["id"]) ?? 0)}:${string(run["conclusion"])}`, kind: "check",
        at: string(run["completed_at"]), repo, number, url: string(run["html_url"]), sha,
        actor: source, check: string(run["name"]), conclusion: string(run["conclusion"]),
      };
      if (this.state.enqueue(["tohru"].filter((bot) => this.config.bots[bot] !== undefined), event)) queued++;
    }
    return queued;
  }

  async read(repo: string, number: number): Promise<JsonObject> {
    const token = await this.token(repo);
    const [owner, name] = repo.split("/");
    const data = await this.github.graphql(token, QUERIES.read, { owner, name, number });
    const node = object(object(data["repository"])["issueOrPullRequest"]);
    if (node["__typename"] === undefined) throw new Refused(`${repo}#${number} doesn't exist`);
    await this.complete(token, node);
    const pull = node["__typename"] === "PullRequest";
    const fork = pull && isFork(node);
    const who = judge(contentOf(node), this.allow);
    const authorized = !fork && ownerAuthorized(node, this.allow);
    const comments = object(node["comments"]);
    const entry = (item: JsonObject, extra: JsonObject = {}) => {
      const trust = label(judge(contentOf(item), this.allow));
      return { actor: trust, login: actor(item["author"])?.login ?? "", url: string(item["url"]), text: string(item["body"]), ...extra };
    };
    return {
      repo, number, kind: pull ? "pull_request" : "issue", url: string(node["url"]), state: threadState(node),
      actor: label(who), login: actor(node["author"])?.login ?? "",
      title: string(node["title"]), titleTrust: label(titleTrusted(node, this.allow, who)),
      text: string(node["body"]), labels: labels(node), authorized,
      ...(pull ? {
        fork, sha: string(node["headRefOid"]), branch: string(node["headRefName"]),
        headVerified: this.state.pushed(repo, string(node["headRefOid"])),
      } : {}),
      earlierComments: Math.max(0, (int(comments["totalCount"]) ?? 0) - objects(comments["nodes"]).length),
      comments: objects(comments["nodes"]).map((item) => entry(item)),
      reviews: objects(object(node["reviews"])["nodes"]).map((item) => entry(item, {
        state: string(item["reviewState"]), sha: string(object(item["commit"])["oid"]),
        notes: objects(object(item["comments"])["nodes"]).map((note) => entry(note, { path: string(note["path"]), line: int(note["line"]) ?? null })),
      })),
    };
  }

  classifyRest(user: unknown): Who {
    const who = actor(user);
    return who === null ? UNTRUSTED : classify(who, this.allow);
  }
}
