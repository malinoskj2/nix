import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { paced } from "./pace.ts";
import { followUps, idList, parseThreadCards, renderDocument, threadsFor } from "./render.ts";
import type { Citation, Thread } from "./render.ts";
import { redact } from "./redact.ts";
import { AnswersError, Session } from "./session.ts";
import type { ErrorKind, Fetch, Quota } from "./session.ts";

const program = "reddit-answers";
const minQuestion = 3;
const maxQuestion = 1000;
const defaultTimeout = 120;
const gapMs = 10_000;

export const usage = `usage: ${program} [-h] [--json] [--timeout SECONDS] QUESTION...

Ask Reddit Answers (reddit.com's AI search) a question, signed out, over plain HTTP.
Prints the answer with inline citations, then the threads it was generated from.

options:
  -h, --help         show this help message and exit
  --json             print the structured result as JSON
  --timeout SECONDS  give up after this many seconds (10-600, default ${defaultTimeout})

Each call starts a fresh anonymous session and stores no credentials. Calls are
spaced at least ${gapMs / 1000} s apart. This uses Reddit's private web endpoints,
which can change or block requests without notice.
`;

interface Options {
  readonly question: string;
  readonly json: boolean;
  readonly timeout: number;
}

class UsageError extends Error {}

function timeoutArgument(value: string | undefined): number {
  if (value === undefined || !/^\d+$/u.test(value)) throw new UsageError("--timeout needs a whole number of seconds");
  const seconds = Number(value);
  if (seconds < 10 || seconds > 600) throw new UsageError("--timeout must be between 10 and 600 seconds");
  return seconds;
}

export function parseArguments(argv: readonly string[]): Options | "help" {
  const words: string[] = [];
  let json = false;
  let timeout = defaultTimeout;
  const rest = [...argv];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === "--") {
      words.push(...rest.splice(0));
    } else if (arg === "-h" || arg === "--help") {
      return "help";
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      timeout = timeoutArgument(arg === "--timeout" ? rest.shift() : arg.slice("--timeout=".length));
    } else if (arg.startsWith("-") && arg.length > 1) {
      throw new UsageError(`unknown option ${JSON.stringify(arg)}`);
    } else {
      words.push(arg);
    }
  }
  const question = words.join(" ").replaceAll(/\s+/gu, " ").trim();
  if (question.length < minQuestion) throw new UsageError("give a question to ask");
  if (question.length > maxQuestion) throw new UsageError(`the question is longer than ${maxQuestion} characters`);
  return { question, json, timeout };
}

export interface Result {
  readonly query: string;
  readonly answer: string;
  readonly citations: readonly Citation[];
  readonly threads: readonly Thread[];
  readonly followUps: readonly string[];
  readonly subreddits: readonly string[];
  readonly quota: Quota | null;
  readonly warnings: readonly string[];
  readonly state: Record<string, unknown>;
}

export interface Dependencies {
  readonly fetch: Fetch;
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly deadline: (ms: number) => AbortSignal;
  readonly uuid: () => string;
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
    uuid: () => randomUUID(),
    stateDir: runtime !== undefined && runtime !== "" ? join(runtime, program) : join(tmpdir(), `${program}-${process.getuid?.() ?? "user"}`),
  };
}


async function answer(options: Options, deps: Dependencies, session: Session): Promise<Result> {
  await session.bootstrap();
  await session.token();
  const stream = await session.ask(options.question, deps.uuid(), new Date(deps.now()));
  const { state } = stream;
  const rendered = renderDocument(stream.document);
  if (rendered.text === "") throw new AnswersError("changed", "Reddit Answers' document had no text this client recognises");
  const postIds = idList(state["posts"], "t3_");
  const warnings: string[] = [];
  let cards = new Map<string, Thread>();
  if (postIds.length > 0) {
    try {
      cards = parseThreadCards(await session.threadCards(postIds));
      if (cards.size === 0) warnings.push("could not read thread titles; listing thread IDs only");
    } catch (error) {
      if (!(error instanceof AnswersError)) throw error;
      warnings.push(`could not look up thread titles (${error.message}); listing thread IDs only`);
    }
  }
  return {
    query: options.question,
    answer: rendered.text,
    citations: rendered.citations,
    threads: threadsFor(postIds, cards, rendered.citations),
    followUps: followUps(state["followUps"]),
    subreddits: idList(state["subreddits"], "t5_"),
    quota: stream.quota,
    warnings,
    state,
  };
}

export function formatText(result: Result): string {
  const lines = [result.answer, ""];
  if (result.threads.length > 0) {
    lines.push("Cited threads:");
    result.threads.forEach((thread, index) => {
      const meta = [
        thread.subreddit,
        thread.score === null ? null : `${thread.score} points`,
        thread.comments === null ? null : `${thread.comments} comments`,
      ].filter((part) => part !== null);
      const title = thread.title ?? thread.id;
      lines.push(`${index + 1}. ${title}${meta.length > 0 ? ` (${meta.join(", ")})` : ""}`, `   ${thread.url}`);
    });
    lines.push("");
  }
  if (result.followUps.length > 0) {
    lines.push("Suggested follow-ups:", ...result.followUps.map((query) => `- ${query}`), "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const hints: Record<ErrorKind, string> = {
  challenge: "Reddit's anonymous session check changed or now demands a CAPTCHA.",
  blocked: "Reddit refused the request; it may be blocking this address or client.",
  rate_limited: "Reddit is rate limiting this address; wait before trying again.",
  quota: "The anonymous Reddit Answers quota is used up for now.",
  changed: "Reddit Answers' private API seems to have changed; this client needs updating.",
  answer_error: "Reddit Answers could not answer this question.",
  network: "The network request failed.",
  timeout: "Reddit Answers did not finish in time.",
};

function fallback(question: string): string {
  const search = `https://www.reddit.com/search/?q=${encodeURIComponent(question)}`;
  const topic = question.replaceAll("'", "'\\''");
  return `Fall back to keyword search instead: last30days --search reddit '${topic}', a web search with site:reddit.com, or ${search}`;
}

function failureOf(error: unknown, signal: AbortSignal, timeout: number): AnswersError {
  if (error instanceof AnswersError) return error;
  const name = error instanceof Error ? error.name : "unknown error";
  if (signal.aborted || name === "TimeoutError" || name === "AbortError") {
    return new AnswersError("timeout", `gave up after the ${timeout} s timeout`);
  }
  return new AnswersError("changed", `unexpected failure: ${name}`);
}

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

  const signal = deps.deadline(options.timeout * 1000);
  const session = new Session(deps.fetch, signal);
  try {
    const pace = { dir: deps.stateDir, gapMs, now: deps.now, sleep: deps.sleep, signal };
    const result = await paced(pace, async () => answer(options, deps, session));
    const warnings = result.warnings.map((warning) => `${program}: warning: ${warning}\n`).join("");
    const stdout = options.json ? `${JSON.stringify(result, null, 2)}\n` : formatText(result);
    return { status: 0, stdout: redact(stdout, session.secrets()), stderr: redact(warnings, session.secrets()) };
  } catch (error) {
    const failure = failureOf(error, signal, options.timeout);
    const message = redact(failure.message, session.secrets());
    const help = fallback(options.question);
    const stderr = `${program}: ${message}\n${hints[failure.kind]}\n${help}\n`;
    const stdout = options.json
      ? `${JSON.stringify({ error: { kind: failure.kind, message, hint: hints[failure.kind] }, fallback: help }, null, 2)}\n`
      : "";
    return { status: 1, stdout, stderr };
  }
}

if (import.meta.main) {
  const { status, stdout, stderr } = await run(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = status;
}
