import type { Session } from "../reddit-answers/session.ts";
import { ReadError, readErrorOf } from "./errors.ts";
import type { ReadErrorKind } from "./errors.ts";
import { BrowserError } from "./firecrawl.ts";
import type { Browser } from "./firecrawl.ts";
import { canonicalPath, commentTree, parseComments, parseListing, parseThread, refusal } from "./parse.ts";
import type { Comment, CommentPage, Cursor, FlatComment, ListedPost, Listing, Post, Thread } from "./parse.ts";

export const listingSorts = ["hot", "new", "top", "rising", "controversial"] as const;
export const times = ["hour", "day", "week", "month", "year", "all"] as const;
export const commentSorts = ["best", "top", "new", "controversial"] as const;
export type ListingSort = (typeof listingSorts)[number];
export type Time = (typeof times)[number];
export type CommentSort = (typeof commentSorts)[number];
export type Source = "direct" | "firecrawl";

export interface SubredditRequest {
  readonly name: string;
  readonly sort: ListingSort;
  readonly time: Time | null;
  readonly limit: number;
}

export interface PostRequest {
  readonly id: string;
  readonly sort: CommentSort;
  readonly limit: number;
}

export interface SubredditResult {
  readonly source: Source;
  readonly subreddit: string;
  readonly sort: ListingSort;
  readonly time: Time | null;
  readonly warnings: readonly string[];
  readonly posts: readonly ListedPost[];
}

export interface PostResult extends Omit<Post, "comments"> {
  readonly source: Source;
  readonly sort: CommentSort;
  readonly warnings: readonly string[];
  readonly body: string;
  readonly commentCount: number | null;
  readonly commentsReturned: number;
  readonly comments: readonly Comment[];
}

export interface ReaderDependencies {
  readonly session: Session;
  readonly signal: AbortSignal;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly browser: (signal: AbortSignal) => Promise<Browser>;
  readonly fallback: boolean;
}

const pageGapMs = 1000;
const retryGapMs = 2000;
const maxPages = 25;
const firstPageTarget = 25;
const missingCommentsTolerated = 2;
const fallbackKinds: ReadonlySet<ReadErrorKind> = new Set(["challenge", "blocked", "changed"]);
const origin = "https://www.reddit.com";

function listingPath({ name, sort, time }: SubredditRequest): string {
  return `/r/${name}/${sort}/${time === null ? "" : `?t=${time}`}`;
}

function postPath({ id, sort }: PostRequest): string {
  return `/comments/${id}/?sort=${sort === "best" ? "confidence" : sort}`;
}

function checkedListing(html: string, { name }: SubredditRequest): Listing {
  const listing = parseListing(html);
  if (listing.posts.length > 0) return listing;
  const reason = refusal(html);
  if (reason !== null) throw new ReadError("not_found", `r/${name}: ${reason}`);
  if (listing.unreadable > 0) throw new ReadError("changed", `r/${name}'s posts are in a form this client doesn't recognise`);
  if (listing.known) return listing;
  if (html.includes("<shreddit-app")) {
    throw new ReadError("not_found", `r/${name} showed no posts; it may not exist, or be private, banned or age-restricted`);
  }
  throw new ReadError("changed", `r/${name} came back as a page this client doesn't recognise`);
}

function checkedComments(thread: Thread, page: CommentPage): void {
  const expected = thread.post.comments ?? 0;
  if (page.comments.length === 0 && expected > missingCommentsTolerated) {
    throw new ReadError("changed", `Reddit counts ${expected} comments on ${thread.post.id} but the page had none`);
  }
}

function checkedThread(html: string, id: string): Thread {
  const thread = parseThread(html, id);
  if (thread !== null) return thread;
  const reason = refusal(html);
  if (reason !== null) throw new ReadError("not_found", `post ${id}: ${reason}`);
  throw new ReadError("changed", `post ${id} came back as a page this client doesn't recognise`);
}

function listingResult(request: SubredditRequest, source: Source, posts: readonly ListedPost[], warnings: readonly string[]): SubredditResult {
  return { source, subreddit: request.name, sort: request.sort, time: request.time, warnings, posts: posts.slice(0, request.limit) };
}

interface Found {
  readonly comments: readonly FlatComment[];
  readonly warnings: readonly string[];
}

function postResult(request: PostRequest, source: Source, thread: Thread, { comments: found, warnings }: Found): PostResult {
  const {
    post: { comments: commentCount, ...post },
    body,
  } = thread;
  const kept = found.slice(0, request.limit);
  const { roots, orphans } = commentTree(kept);
  const notes = [...warnings];
  if (orphans > 0) notes.push(`${orphans} replies are listed at the top level because their parent comment was not returned`);
  if (commentCount !== null && kept.length < commentCount) notes.push(`returned ${kept.length} of the ${commentCount} comments Reddit counts`);
  return { source, sort: request.sort, warnings: notes, ...post, body, commentCount, commentsReturned: kept.length, comments: roots };
}

async function addPages(
  posts: Map<string, ListedPost>,
  first: string | null,
  { name, limit }: SubredditRequest,
  { session, signal, sleep }: ReaderDependencies,
): Promise<string[]> {
  let next = first;
  for (let page = 1; next !== null && posts.size < limit; page++) {
    if (page >= maxPages) return [`stopped after ${maxPages} pages`];
    await sleep(pageGapMs, signal);
    const more = parseListing((await session.page(next, `Reading r/${name}`)).html);
    const fresh = more.posts.filter((post) => !posts.has(post.id));
    for (const post of fresh) posts.set(post.id, post);
    ({ next } = more);
    if (fresh.length === 0 && next !== null) return ["stopped early: a page brought no new posts"];
  }
  return [];
}

async function directListing(request: SubredditRequest, deps: ReaderDependencies): Promise<SubredditResult> {
  const first = checkedListing((await deps.session.page(listingPath(request), `Reading r/${request.name}`)).html, request);
  const posts = new Map(first.posts.map((post) => [post.id, post]));
  let warnings: string[];
  try {
    warnings = await addPages(posts, first.next, request, deps);
  } catch (error) {
    if (posts.size < Math.min(request.limit, firstPageTarget)) throw error;
    warnings = [`stopped early: ${readErrorOf(error, deps.signal).message}`];
  }
  return listingResult(request, "direct", [...posts.values()], warnings);
}

async function threadPage(request: PostRequest, { session }: ReaderDependencies): Promise<string> {
  const what = `Reading post ${request.id}`;
  const path = postPath(request);
  const { html } = await session.page(path, what);
  const canonical = parseThread(html, request.id) === null ? canonicalPath(html) : null;
  return canonical === null ? html : (await session.page(`${canonical}${new URL(path, origin).search}`, what)).html;
}

function takeNext(queue: Cursor[]): Cursor | undefined {
  const topLevel = queue.findIndex((cursor) => cursor.topLevel);
  return queue.splice(Math.max(0, topLevel), 1)[0];
}

async function loadComments(first: CommentPage, limit: number, { session, signal, sleep }: ReaderDependencies): Promise<Found> {
  const comments = new Map(first.comments.map((comment) => [comment.id, comment]));
  const queue = [...first.cursors];
  const warnings: string[] = [];
  for (let page = 1; comments.size < limit; page++) {
    const cursor = takeNext(queue);
    if (cursor === undefined) break;
    if (page >= maxPages) {
      warnings.push(`stopped after ${maxPages} pages of comments`);
      break;
    }
    try {
      await sleep(pageGapMs, signal);
      const more = parseComments((await session.partial(cursor.source, cursor.cursor, "Loading more comments")).html);
      for (const comment of more.comments) if (!comments.has(comment.id)) comments.set(comment.id, comment);
      queue.push(...more.cursors);
    } catch (error) {
      warnings.push(`stopped loading comments early: ${readErrorOf(error, signal).message}`);
      break;
    }
  }
  return { comments: [...comments.values()], warnings };
}

async function directPost(request: PostRequest, deps: ReaderDependencies): Promise<PostResult> {
  const html = await threadPage(request, deps);
  const thread = checkedThread(html, request.id);
  const first = parseComments(html);
  checkedComments(thread, first);
  return postResult(request, "direct", thread, await loadComments(first, request.limit, deps));
}

async function rendered<T>(path: string, read: (html: string) => T, { browser, signal, sleep }: ReaderDependencies): Promise<T> {
  const { html, close } = await browser(signal);
  try {
    const attempt = async (): Promise<T> => read(await html(`${origin}${path}`));
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof ReadError && error.kind === "not_found") throw error;
      signal.throwIfAborted();
      await sleep(retryGapMs, signal);
      return await attempt();
    }
  } finally {
    await close();
  }
}

async function withFallback<T>(deps: ReaderDependencies, direct: () => Promise<T>, path: string, read: (html: string) => T): Promise<T> {
  let failure: ReadError;
  try {
    await deps.session.bootstrap();
    return await direct();
  } catch (error) {
    failure = readErrorOf(error, deps.signal);
  }
  if (!deps.fallback || !fallbackKinds.has(failure.kind)) throw failure;
  try {
    return await rendered(path, read, deps);
  } catch (error) {
    if (deps.signal.aborted) throw readErrorOf(error, deps.signal);
    if (error instanceof ReadError && error.kind === "not_found") throw error;
    const reason = error instanceof BrowserError ? error.message : readErrorOf(error, deps.signal).message;
    throw new ReadError("fallback_failed", `${failure.message} (${failure.kind}); the Firecrawl fallback then failed: ${reason}`);
  }
}

export async function readSubreddit(request: SubredditRequest, deps: ReaderDependencies): Promise<SubredditResult> {
  return withFallback(
    deps,
    async () => directListing(request, deps),
    listingPath(request),
    (html) => {
      const { posts, next } = checkedListing(html, request);
      const short = posts.length < request.limit && next !== null;
      return listingResult(request, "firecrawl", posts, short ? [`the fallback reads one page: ${posts.length} posts`] : []);
    },
  );
}

export async function readPost(request: PostRequest, deps: ReaderDependencies): Promise<PostResult> {
  return withFallback(
    deps,
    async () => directPost(request, deps),
    postPath(request),
    (html) => {
      const thread = checkedThread(html, request.id);
      const page = parseComments(html);
      checkedComments(thread, page);
      return postResult(request, "firecrawl", thread, { comments: page.comments, warnings: [] });
    },
  );
}
