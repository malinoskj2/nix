import { formCursors, markdownById, openTags, withoutScripts } from "./html.ts";
import type { Attributes } from "./html.ts";

export interface Post {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly subreddit: string | null;
  readonly score: number | null;
  readonly comments: number | null;
  readonly created: string | null;
  readonly permalink: string;
  readonly url: string;
  readonly type: string | null;
  readonly stickied: boolean;
}

export interface ListedPost extends Post {
  readonly textPreview: string;
}

export interface FlatComment {
  readonly id: string;
  readonly parentId: string | null;
  readonly author: string;
  readonly body: string;
  readonly score: number | null;
  readonly created: string | null;
  readonly permalink: string | null;
}

export interface Comment extends Omit<FlatComment, "parentId"> {
  readonly replies: Comment[];
}

export interface Cursor {
  readonly source: string;
  readonly cursor: string;
  readonly topLevel: boolean;
}

export interface Listing {
  readonly posts: readonly ListedPost[];
  readonly unreadable: number;
  readonly next: string | null;
  readonly known: boolean;
}

export interface Thread {
  readonly post: Post;
  readonly body: string;
}

export interface CommentPage {
  readonly comments: readonly FlatComment[];
  readonly cursors: readonly Cursor[];
}

const origin = "https://www.reddit.com";
const previewLength = 500;
const deleted = "[deleted]";

function absolute(path: string): string {
  return path.startsWith("/") ? `${origin}${path}` : path;
}

function integer(value: string | undefined): number | null {
  return value !== undefined && /^-?\d+$/u.test(value) ? Number(value) : null;
}

function timestamp(value: string | undefined): string | null {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(?:\+00:?00|Z)$/u.exec(value ?? "");
  return match?.[1] === undefined ? null : `${match[1]}Z`;
}

function isPromoted(tag: Attributes): boolean {
  return tag.has("promoted") || tag.has("is-promoted") || /\bpromoted/u.test(tag.get("class") ?? "");
}

function postOf(tag: Attributes): Post | null {
  const id = tag.get("id") ?? "";
  const title = tag.get("post-title") ?? "";
  const permalink = tag.get("permalink") ?? "";
  if (!/^t3_[a-z0-9]+$/u.test(id) || title === "" || !permalink.startsWith("/")) return null;
  return {
    id: id.slice("t3_".length),
    title,
    author: tag.get("author") ?? deleted,
    subreddit: tag.get("subreddit-name") ?? null,
    score: integer(tag.get("score")),
    comments: integer(tag.get("comment-count")),
    created: timestamp(tag.get("created-timestamp")),
    permalink: absolute(permalink),
    url: absolute(tag.get("content-href") ?? permalink),
    type: tag.get("post-type") ?? null,
    stickied: tag.has("stickied"),
  };
}

function postBody(html: string, id: string): string {
  return markdownById(html, `t3_${id}-post-rtjson-content`) ?? "";
}

function preview(text: string): string {
  const line = text.replaceAll(/\s+/gu, " ").trim();
  return line.length > previewLength ? `${line.slice(0, previewLength).trimEnd()}…` : line;
}

function nextListing(html: string): string | null {
  for (const tag of openTags(html, "faceplate-partial")) {
    const source = tag.get("src") ?? "";
    if (source.startsWith("/svc/shreddit/") && new URL(source, origin).searchParams.has("after")) return source;
  }
  return null;
}

export function parseListing(page: string): Listing {
  const html = withoutScripts(page);
  const tags = openTags(html, "shreddit-post").filter((tag) => !isPromoted(tag));
  const posts = tags.map(postOf).filter((post) => post !== null);
  return {
    posts: posts.map((post) => ({ ...post, textPreview: preview(postBody(html, post.id)) })),
    unreadable: tags.length - posts.length,
    next: nextListing(html),
    known: html.includes("<shreddit-subreddit-header"),
  };
}

export function parseThread(page: string, id: string): Thread | null {
  const html = withoutScripts(page);
  const post = openTags(html, "shreddit-post").map(postOf).find((candidate) => candidate?.id === id);
  return post === null || post === undefined ? null : { post, body: postBody(html, id) };
}

export function parseComments(page: string): CommentPage {
  const html = withoutScripts(page);
  const comments = openTags(html, "shreddit-comment").flatMap((tag): FlatComment[] => {
    const id = tag.get("thingid") ?? "";
    if (!/^t1_[a-z0-9]+$/u.test(id)) return [];
    const permalink = tag.get("permalink");
    return [
      {
        id: id.slice("t1_".length),
        parentId: tag.get("parentid")?.replace(/^t1_/u, "") ?? null,
        author: tag.get("author") ?? deleted,
        body: markdownById(html, `${id}-comment-rtjson-content`) ?? "",
        score: integer(tag.get("score")),
        created: timestamp(tag.get("created")),
        permalink: permalink === undefined ? null : absolute(permalink),
      },
    ];
  });
  const cursors = formCursors(html)
    .filter(({ source }) => source.startsWith("/svc/shreddit/more-comments/"))
    .map(({ source, cursor }) => ({ source, cursor, topLevel: new URL(source, origin).searchParams.has("top-level") }));
  return { comments, cursors };
}

export function canonicalPath(html: string): string | null {
  const value = openTags(html, "div").find((tag) => tag.get("id") === "canonical-url-updater")?.get("value");
  if (value === undefined || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.origin === origin && url.pathname.includes("/comments/") ? url.pathname : null;
}

export function refusal(html: string): string | null {
  return markdownById(html, "shreddit-forbidden-title")?.replace(/^#+ /u, "") ?? null;
}

export function commentTree(flat: readonly FlatComment[]): { readonly roots: Comment[]; readonly orphans: number } {
  const byId = new Map(flat.map(({ parentId: _parent, ...comment }): [string, Comment] => [comment.id, { ...comment, replies: [] }]));
  const roots: Comment[] = [];
  let orphans = 0;
  for (const { id, parentId } of flat) {
    const comment = byId.get(id);
    if (comment === undefined) continue;
    const parent = parentId === null ? undefined : byId.get(parentId);
    if (parentId !== null && parent === undefined) orphans++;
    (parent?.replies ?? roots).push(comment);
  }
  return { roots, orphans };
}
