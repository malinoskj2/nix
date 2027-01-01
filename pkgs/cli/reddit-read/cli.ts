import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { paced } from "../reddit-answers/pace.ts";
import { redact, redactValues } from "../reddit-answers/redact.ts";
import { Session } from "../reddit-answers/session.ts";
import type { Fetch } from "../reddit-answers/session.ts";
import { readErrorOf } from "./errors.ts";
import type { ReadErrorKind } from "./errors.ts";
import { startFirecrawl } from "./firecrawl.ts";
import type { Browser } from "./firecrawl.ts";
import type { Comment } from "./parse.ts";
import { commentSorts, listingSorts, readPost, readSubreddit, times } from "./reader.ts";
import type { PostRequest, PostResult, SubredditRequest, SubredditResult } from "./reader.ts";

const program = "reddit-read";
const defaultTimeout = 120;
const gapMs = 10_000;
const maxLimit = 200;

export const usage = `usage: ${program} subreddit NAME [--sort SORT] [--time TIME] [--limit N] [options]
       ${program} post URL-OR-ID [--sort SORT] [--limit N] [options]

Read a subreddit's posts, or one post with its comments, signed out.

subreddit:
  --sort SORT        ${listingSorts.join(", ")} (default hot)
  --time TIME        ${times.join(", ")} (default day; only for top and controversial)
  --limit N          posts to return, 1-${maxLimit} (default 25)

post:
  --sort SORT        ${commentSorts.join(", ")} (default best)
  --limit N          comments to return, replies included, 1-${maxLimit} (default 50)

options:
  --json             print the result as JSON
  --fallback WHEN    auto or never: render the page in a local browser when Reddit
                     refuses the direct request (default auto)
  --timeout SECONDS  give up after this many seconds (10-600, default ${defaultTimeout})
  -h, --help         show this help message and exit

Each call starts a fresh anonymous session and stores no credentials. Calls are
spaced at least ${gapMs / 1000} s apart. Exit status: 0 success, 1 failure, 2 bad arguments.
`;

type Command =
  | { readonly kind: "subreddit"; readonly request: SubredditRequest }
  | { readonly kind: "post"; readonly request: PostRequest };

interface Options {
  readonly command: Command;
  readonly json: boolean;
  readonly fallback: boolean;
  readonly timeout: number;
}

class UsageError extends Error {}

function choice<const T extends string>(name: string, value: string | undefined, allowed: readonly T[], otherwise: T): T {
  if (value === undefined) return otherwise;
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) throw new UsageError(`${name} must be one of ${allowed.join(", ")}`);
  return found;
}

interface Range {
  readonly min: number;
  readonly max: number;
  readonly otherwise: number;
}

function whole(name: string, value: string | undefined, { min, max, otherwise }: Range): number {
  if (value === undefined) return otherwise;
  const parsed = /^\d+$/u.test(value) ? Number(value) : Number.NaN;
  if (!(parsed >= min && parsed <= max)) throw new UsageError(`${name} must be a whole number from ${min} to ${max}`);
  return parsed;
}

function subredditName(value: string): string {
  const name = /^(?:https:\/\/(?:\w+\.)?reddit\.com)?\/?(?:r\/)?(\w{2,21})\/?$/u.exec(value)?.[1];
  if (name === undefined) throw new UsageError(`${JSON.stringify(value)} is not a subreddit name`);
  return name;
}

export function postId(value: string): string {
  const id =
    /^(?:t3_)?([a-z0-9]{2,13})$/iu.exec(value)?.[1] ??
    /^(?:https?:\/\/(?:\w+\.)?reddit\.com)?\/(?:(?:r|user|u)\/[\w-]+\/)?comments\/([a-z0-9]{2,13})(?:[/?#]|$)/iu.exec(value)?.[1] ??
    /^https?:\/\/redd\.it\/([a-z0-9]{2,13})\/?(?:[?#]|$)/iu.exec(value)?.[1];
  if (id === undefined) throw new UsageError(`${JSON.stringify(value)} is not a Reddit post URL or ID`);
  return id.toLowerCase();
}

function parsedArguments(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean", default: false },
        sort: { type: "string" },
        time: { type: "string" },
        limit: { type: "string" },
        fallback: { type: "string" },
        timeout: { type: "string" },
      },
    });
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError(error.message);
    throw error;
  }
}

export function parseArguments(argv: readonly string[]): Options | "help" {
  const { values, positionals } = parsedArguments(argv);
  if (values.help === true) return "help";
  const [kind, target, ...extra] = positionals;
  if (kind !== "subreddit" && kind !== "post") throw new UsageError("start with subreddit or post");
  if (target === undefined || extra.length > 0) {
    throw new UsageError(kind === "subreddit" ? "give one subreddit name" : "give one post URL or ID");
  }
  const common = {
    json: values.json,
    fallback: choice("--fallback", values.fallback, ["auto", "never"], "auto") === "auto",
    timeout: whole("--timeout", values.timeout, { min: 10, max: 600, otherwise: defaultTimeout }),
  };
  if (kind === "post") {
    if (values.time !== undefined) throw new UsageError("--time applies to subreddit listings only");
    const sort = choice("--sort", values.sort, commentSorts, "best");
    const limit = whole("--limit", values.limit, { min: 1, max: maxLimit, otherwise: 50 });
    return { ...common, command: { kind, request: { id: postId(target), sort, limit } } };
  }
  const sort = choice("--sort", values.sort, listingSorts, "hot");
  const timed = sort === "top" || sort === "controversial";
  if (!timed && values.time !== undefined) throw new UsageError("--time needs --sort top or --sort controversial");
  const time = timed ? choice("--time", values.time, times, "day") : null;
  const limit = whole("--limit", values.limit, { min: 1, max: maxLimit, otherwise: 25 });
  return { ...common, command: { kind, request: { name: subredditName(target), sort, time, limit } } };
}

export interface Dependencies {
  readonly fetch: Fetch;
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly deadline: (ms: number) => AbortSignal;
  readonly browser: (signal: AbortSignal) => Promise<Browser>;
  readonly stateDir: string;
}

export function defaultDependencies(env: NodeJS.ProcessEnv = process.env): Dependencies {
  const runtime = env["XDG_RUNTIME_DIR"];
  return {
    fetch: async (input, init) => fetch(input, init),
    now: () => Date.now(),
    sleep: async (ms, signal) => {
      await delay(ms, undefined, { signal });
    },
    deadline: (ms) => AbortSignal.timeout(ms),
    browser: async (signal) => startFirecrawl(signal, env),
    stateDir: runtime !== undefined && runtime !== "" ? join(runtime, program) : join(tmpdir(), `${program}-${process.getuid?.() ?? "user"}`),
  };
}

function facts(...parts: readonly (string | null)[]): string {
  return parts.filter((part) => part !== null).join(" · ");
}

function counted(count: number | null, unit: string): string | null {
  return count === null ? null : `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : `${prefix}${line}`))
    .join("\n");
}

function listingText(result: SubredditResult): string {
  const heading = facts(`r/${result.subreddit}`, result.sort, result.time, counted(result.posts.length, "post"), result.source);
  const posts = result.posts.map((post, index) =>
    [
      `${index + 1}. ${post.title}`,
      `   ${facts(counted(post.score, "point"), counted(post.comments, "comment"), `u/${post.author}`, post.created, post.type, post.stickied ? "stickied" : null)}`,
      `   ${post.permalink}`,
      ...(post.url === post.permalink ? [] : [`   ${post.url}`]),
      ...(post.textPreview === "" ? [] : [`   ${post.textPreview}`]),
    ].join("\n"),
  );
  return `${[heading, ...posts].join("\n\n")}\n`;
}

function commentText(comment: Comment, depth: number): string {
  const heading = facts(`u/${comment.author}`, counted(comment.score, "point"), comment.created, comment.permalink);
  const own = indent(`${heading}\n${comment.body === "" ? "(no text)" : comment.body}`, "  ".repeat(depth));
  return [own, ...comment.replies.map((reply) => commentText(reply, depth + 1))].join("\n\n");
}

function postText(result: PostResult): string {
  const meta = facts(
    result.subreddit === null ? null : `r/${result.subreddit}`,
    `u/${result.author}`,
    counted(result.score, "point"),
    counted(result.commentCount, "comment"),
    result.created,
    result.source,
  );
  const links = result.url === result.permalink ? [result.permalink] : [result.permalink, result.url];
  return `${[
    [result.title, meta, ...links].join("\n"),
    ...(result.body === "" ? [] : [result.body]),
    `Comments (${result.commentsReturned}, sorted by ${result.sort}):`,
    ...result.comments.map((comment) => commentText(comment, 0)),
  ].join("\n\n")}\n`;
}

const hints: Record<ReadErrorKind, string> = {
  challenge: "Reddit's anonymous session check changed or now demands a CAPTCHA.",
  blocked: "Reddit refused the request; it may be blocking this address or client.",
  rate_limited: "Reddit is rate limiting this address; wait before trying again.",
  changed: "Reddit's pages seem to have changed; this client needs updating.",
  not_found: "Check the name or link; private, banned and age-restricted pages can't be read signed out.",
  fallback_failed: "Neither the direct request nor the local browser could read the page.",
  network: "The network request failed.",
  timeout: "Reddit did not answer in time; --timeout raises the limit.",
};

export interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function run(argv: readonly string[], deps: Dependencies = defaultDependencies()): Promise<CliResult> {
  let options: Options | "help";
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return { status: 2, stdout: "", stderr: `${usage}\n${program}: error: ${error.message}\n` };
  }
  if (options === "help") return { status: 0, stdout: usage, stderr: "" };

  const { command, json, fallback, timeout } = options;
  const signal = deps.deadline(timeout * 1000);
  const session = new Session(deps.fetch, signal);
  const reader = { session, signal, sleep: deps.sleep, browser: deps.browser, fallback };
  try {
    const pace = { dir: deps.stateDir, gapMs, now: deps.now, sleep: deps.sleep, signal };
    const { result, text } = await paced(pace, async () => {
      if (command.kind === "subreddit") {
        const listing = await readSubreddit(command.request, reader);
        return { result: listing, text: () => listingText(listing) };
      }
      const post = await readPost(command.request, reader);
      return { result: post, text: () => postText(post) };
    });
    const stdout = json ? `${JSON.stringify(result, null, 2)}\n` : text();
    const warnings = result.warnings.map((warning) => `${program}: warning: ${warning}\n`).join("");
    return { status: 0, stdout: redactValues(stdout, session.secrets()), stderr: redact(warnings, session.secrets()) };
  } catch (error) {
    const { kind, message: raw } = readErrorOf(error, signal);
    const message = redact(raw, session.secrets());
    const stdout = json ? `${JSON.stringify({ error: { kind, message, hint: hints[kind] } }, null, 2)}\n` : "";
    return { status: 1, stdout, stderr: `${program}: ${kind}: ${message}\n${hints[kind]}\n` };
  }
}

if (import.meta.main) {
  for (const [name, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.once(name, () => {
      process.exit(code);
    });
  }
  const { status, stdout, stderr } = await run(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = status;
}
