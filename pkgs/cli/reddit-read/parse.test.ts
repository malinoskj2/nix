import assert from "node:assert/strict";
import { test } from "node:test";

import { markdownById } from "./html.ts";
import { ad, comment, listing, moreComments, post, refused, thread } from "./pages.fixture.ts";
import { canonicalPath, commentTree, parseComments, parseListing, parseThread, refusal } from "./parse.ts";

function markdown(html: string): string | null {
  return markdownById(`<div id="x">${html}</div><p>outside</p>`, "x");
}

await test("a listing gives each post's fields and drops both kinds of ad", () => {
  const body = "<p>One &amp; <strong>two</strong></p><p>three</p>";
  const page = parseListing(listing([post({ id: "aaa111", title: "Why &quot;A&quot; &gt; B?", body, extra: "stickied" }), ad, post({ id: "bbb222" })], "abc%3D"));
  assert.deepEqual(page.posts.map(({ id }) => id), ["aaa111", "bbb222"]);
  assert.deepEqual(page.posts[0], {
    id: "aaa111",
    title: 'Why "A" > B?',
    author: "alice",
    subreddit: "widgets",
    score: 17,
    comments: 2,
    created: "2026-12-31T07:56:28Z",
    permalink: "https://www.reddit.com/r/widgets/comments/aaa111/slug/",
    url: "https://www.reddit.com/r/widgets/comments/aaa111/slug/",
    type: "text",
    stickied: true,
    textPreview: "One & **two** three",
  });
  assert.equal(page.next, "/svc/shreddit/community-more-posts/hot/?after=abc%3D&t=DAY&name=widgets");
  assert.equal(page.unreadable, 0);
  assert.equal(page.known, true);
});

await test("a post without an ID or title counts as unreadable instead of vanishing", () => {
  const page = parseListing(listing([`<shreddit-post permalink="/r/widgets/comments/x/" author="a"></shreddit-post>`], null));
  assert.deepEqual([page.posts.length, page.unreadable, page.next], [0, 1, null]);
});

await test("bodies become Markdown", () => {
  assert.equal(markdown(`<p>See <a href="/r/x/">this</a>\n and <code>a  &lt;b&gt;</code><br>next</p>`), "See [this](https://www.reddit.com/r/x/) and `a  <b>`\nnext");
  assert.equal(markdown("<ol><li><p>one</p><ul><li>inner</li></ul></li><li>two</li></ol>"), "1. one\n   - inner\n2. two");
  assert.equal(markdown("<blockquote><p>a</p><p>b</p></blockquote><pre><code>x\n  y\n</code></pre>"), "> a\n>\n> b\n\n```\nx\n  y\n```");
  assert.equal(
    markdown("<table><thead><tr><th>k</th><th>v</th></tr><tr></tr></thead><tbody><tr><td>a|b</td><td>1</td></tr></tbody></table>"),
    "| k | v |\n| --- | --- |\n| a\\|b | 1 |",
  );
  assert.equal(markdown("<div><div>kept</div></div><svg><path></path></svg><script>no()</script>"), "kept");
});

await test("comments nest under their parents and each keeps only its own text", () => {
  const html = thread(
    post({ id: "aaa111", body: "<p>Body</p>" }),
    comment("c1", null, "first", comment("c2", "c1", "reply", moreComments("startingDepth=2", "deep="))) + comment("c3", null, "second") + moreComments("top-level=1&amp;sort=top", "top="),
  );
  assert.equal(parseThread(html, "aaa111")?.body, "Body");
  assert.equal(parseThread(html, "zzz999"), null);
  const { comments, cursors } = parseComments(html);
  const { roots, orphans } = commentTree(comments);
  assert.equal(orphans, 0);
  assert.deepEqual(roots.map(({ id, body, replies }) => [id, body, replies.map((reply) => [reply.id, reply.body])]), [
    ["c1", "first", [["c2", "reply"]]],
    ["c3", "second", []],
  ]);
  assert.deepEqual(cursors, [
    { source: "/svc/shreddit/more-comments/widgets/t3_aaa111?startingDepth=2", cursor: "deep=", topLevel: false },
    { source: "/svc/shreddit/more-comments/widgets/t3_aaa111?top-level=1&sort=top", cursor: "top=", topLevel: true },
  ]);
});

await test("a reply whose parent is missing is kept and counted", () => {
  const { roots, orphans } = commentTree(parseComments(comment("c9", "gone", "late")).comments);
  assert.deepEqual([roots.length, orphans], [1, 1]);
});

await test("the canonical path and a refusal are read from Reddit's stub pages", () => {
  const stub = (url: string): string => `<div id="canonical-url-updater" value="${url}"></div>`;
  assert.equal(canonicalPath(stub("https://www.reddit.com/r/widgets/comments/aaa111/slug/")), "/r/widgets/comments/aaa111/slug/");
  assert.equal(canonicalPath(stub("https://example.org/r/widgets/comments/aaa111/slug/")), null);
  assert.equal(refusal(refused("Page not found")), "Page not found");
  assert.equal(refusal(listing([], null)), null);
});
