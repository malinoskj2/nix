import assert from "node:assert/strict";
import { test } from "node:test";

import { followUps, idList, parseThreadCards, renderDocument, threadsFor } from "./render.ts";
import { AnswersError, readStream, solveChallenge } from "./session.ts";
import { applyPatch, parseSse, StreamFormatError } from "./stream.ts";

await test("parseSse splits events, joins data lines and skips comments", () => {
  const events = parseSse(": hello\r\nid: 1\r\nevent: patch\r\ndata: [1,\r\ndata: 2]\r\n\r\nevent: success\ndata: {}\n\ndata: tail");
  assert.deepEqual(events, [
    { event: "patch", data: "[1,\n2]" },
    { event: "success", data: "{}" },
    { event: "message", data: "tail" },
  ]);
});

await test("applyPatch handles replace, add, remove, move and copy", () => {
  let state = applyPatch({}, [{ op: "replace", path: "", value: { list: ["a", "b"], obj: { k: 1 } } }]);
  state = applyPatch(state, [
    { op: "add", path: "/list/-", value: "c" },
    { op: "add", path: "/list/0", value: "z" },
    { op: "move", from: "/list/3", path: "/list/1" },
    { op: "copy", from: "/obj", path: "/copy" },
    { op: "replace", path: "/obj/k", value: 2 },
    { op: "remove", path: "/list/0" },
    { op: "add", path: "/a~1b", value: true },
    { op: "test", path: "/obj", value: { k: 2 } },
    { op: "add", path: "/nothing", value: null },
    { op: "test", path: "/nothing", value: null },
    { op: "remove", path: "/nothing" },
  ]);
  assert.deepEqual(state, { list: ["c", "a", "b"], obj: { k: 2 }, copy: { k: 1 }, "a/b": true });
});

await test("applyPatch rejects unknown operations and missing paths", () => {
  assert.throws(() => applyPatch({}, [{ op: "frobnicate", path: "/x" }]), StreamFormatError);
  assert.throws(() => applyPatch({}, [{ op: "replace", path: "/missing/x", value: 1 }]), StreamFormatError);
  assert.throws(() => applyPatch({}, [{ op: "replace", path: "/missing", value: 1 }]), StreamFormatError);
  assert.throws(() => applyPatch({ a: [1] }, [{ op: "replace", path: "/a/1", value: 2 }]), StreamFormatError);
  assert.throws(() => applyPatch({}, [{ op: "add", path: "/a" }]), StreamFormatError);
  assert.throws(() => applyPatch({ a: 1 }, [{ op: "replace", path: "/a" }]), StreamFormatError);
  assert.throws(() => applyPatch({ a: 1 }, [{ op: "test", path: "/a" }]), StreamFormatError);
  assert.throws(() => applyPatch({ a: 1 }, [{ op: "test", path: "/a", value: 2 }]), StreamFormatError);
  assert.throws(() => applyPatch({}, [{ op: "test", path: "/a", value: 1 }]), StreamFormatError);
  assert.throws(() => applyPatch({ a: [] }, [{ op: "add", path: "/a/5", value: 1 }]), StreamFormatError);
  assert.throws(() => applyPatch({}, { op: "add" }), StreamFormatError);
});

const doc = [
  { e: "ra:reasoning", c: [{ e: "ra:thinking_step", title: "Thinking..." }] },
  { e: "par", c: [{ e: "text", t: "Short answer first." }] },
  { e: "h", l: 3, c: [{ e: "raw", t: "Options" }] },
  {
    e: "list",
    o: false,
    c: [
      {
        e: "li",
        c: [
          {
            e: "par",
            c: [
              { e: "text", t: "Pick A: it is cheap. " },
              { e: "link", t: '"A is great value."', u: "https://www.reddit.com/r/widgets/comments/abc123/comment/def456/" },
              { e: "ra:source", id: "t1_def456", subreddit_name: "r/widgets", type: "comment", c: [] },
            ],
          },
        ],
      },
      {
        e: "li",
        c: [
          {
            e: "par",
            c: [
              { e: "text", t: "Or B. " },
              { e: "link", t: "", u: "https://www.reddit.com/r/gadgets/comments/xyz789/b_review/" },
            ],
          },
        ],
      },
    ],
  },
  { e: "ra:carousel", c: [{ e: "ra:product_card", id: "p1" }] },
];

await test("renderDocument prints headings, lists and inline citations and skips widgets", () => {
  const { text, citations } = renderDocument(doc);
  assert.equal(
    text,
    [
      "Short answer first.",
      "### Options",
      '- Pick A: it is cheap. "A is great value." [r/widgets https://www.reddit.com/r/widgets/comments/abc123/comment/def456/]\n- Or B. [r/gadgets https://www.reddit.com/r/gadgets/comments/xyz789/b_review/]',
    ].join("\n\n"),
  );
  assert.deepEqual(citations, [
    {
      quote: '"A is great value."',
      url: "https://www.reddit.com/r/widgets/comments/abc123/comment/def456/",
      subreddit: "r/widgets",
      id: "t1_def456",
    },
    { quote: "", url: "https://www.reddit.com/r/gadgets/comments/xyz789/b_review/", subreddit: "r/gadgets", id: null },
  ]);
});

await test("parseThreadCards reads the tracking context and threadsFor falls back to IDs", () => {
  const context = JSON.stringify({
    post: { id: "t3_abc123", title: "Which widget? A & B", url: "/r/widgets/comments/abc123/which_widget/", score: 12, number_comments: 7 },
    subreddit: { id: "t5_1", name: "widgets" },
  }).replaceAll('"', "&quot;").replaceAll(/&(?!quot;)/gu, "&amp;");
  const html = `<div><a href="/r/widgets/comments/abc123/which_widget/"><ac-track data-faceplate-tracking-context="${context}"></ac-track></a><ac-track data-faceplate-tracking-context="{broken"></ac-track></div>`;
  const cards = parseThreadCards(html);
  assert.deepEqual([...cards.values()], [
    {
      id: "t3_abc123",
      title: "Which widget? A & B",
      subreddit: "r/widgets",
      url: "https://www.reddit.com/r/widgets/comments/abc123/which_widget/",
      score: 12,
      comments: 7,
    },
  ]);
  const { citations } = renderDocument(doc);
  const threads = threadsFor(["t3_abc123", "t3_xyz789"], cards, citations);
  assert.deepEqual(threads[1], {
    id: "t3_xyz789",
    title: null,
    subreddit: "r/gadgets",
    url: "https://www.reddit.com/comments/xyz789/",
    score: null,
    comments: null,
  });
});

await test("idList and followUps keep only well-formed entries", () => {
  assert.deepEqual(idList([{ ID: "t3_a1" }, null, { ID: "t3_a1" }, { ID: "t1_b2" }, { ID: "t3_<x>" }], "t3_"), ["t3_a1"]);
  assert.deepEqual(followUps([{ query: "next?" }, { query: " " }, {}]), ["next?"]);
});

const same = (text: string): string => text;

function sse(...events: [string, unknown][]): string {
  return events.map(([event, data], index) => `id: ${index + 1}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

await test("readStream rebuilds the final state", () => {
  const stream = readStream(
    sse(
      ["userQuota", { queriesRemaining: 9, timeUntilResetSeconds: 60 }],
      ["patch", [{ op: "replace", path: "", value: { posts: [], richtext: { document: [] } } }]],
      ["ping", {}],
      ["patch", [{ op: "add", path: "/richtext/document/-", value: { e: "par", c: [{ e: "text", t: "Hi" }] } }]],
      ["success", {}],
    ),
    same,
  );
  assert.deepEqual(stream.quota, { queriesRemaining: 9, timeUntilResetSeconds: 60 });
  assert.equal(renderDocument(stream.document).text, "Hi");
  assert.deepEqual(stream.events, { userQuota: 1, patch: 2, ping: 1, success: 1 });
});

function kind(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof AnswersError) return error.kind;
    throw error;
  }
  return "none";
}

await test("readStream classifies truncated, empty, quota and error streams", () => {
  const start: [string, unknown] = ["patch", [{ op: "replace", path: "", value: { richtext: { document: [{ e: "par" }] } } }]];
  assert.equal(kind(() => readStream(sse(start), same)), "changed");
  assert.equal(kind(() => readStream(sse(["success", {}]), same)), "changed");
  assert.equal(kind(() => readStream(sse(["userQuota", { queriesRemaining: 0 }], ["success", {}]), same)), "quota");
  assert.equal(kind(() => readStream(sse(start, ["error", { message: "something broke" }]), same)), "answer_error");
  assert.equal(kind(() => readStream(sse(["patch", [{ op: "nope", path: "" }]]), same)), "changed");
  assert.equal(kind(() => readStream(sse(start, ["frobnicate", {}], ["success", {}]), same)), "changed");
  assert.equal(kind(() => readStream(sse(start, ["message", {}], ["success", {}]), same)), "changed");
  assert.equal(kind(() => readStream(sse(start, ["ping", {}], ["success", {}]), same)), "none");
});

await test("solveChallenge doubles the seed and keeps the form's hidden inputs", () => {
  const html = `<script>e.elements.namedItem("solution").value=n,await(async e=>e+e)("0a1b2c3d4e5f6789")</script>
    <form hidden method="GET" action="/answers/"><input type="hidden" name="solution" />
    <input type="hidden" name="js_challenge" value="1"/><input type="hidden" name="jsc_token" value="feed"/>
    <input type="hidden" name="jsc_orig_r" value=""/></form>`;
  const url = solveChallenge(html, "https://www.reddit.com/answers/");
  assert.ok(url);
  assert.equal(url.origin + url.pathname, "https://www.reddit.com/answers/");
  assert.equal(url.searchParams.get("solution"), "0a1b2c3d4e5f67890a1b2c3d4e5f6789");
  assert.equal(url.searchParams.get("jsc_token"), "feed");
  assert.equal(url.searchParams.get("jsc_orig_r"), "");
  assert.equal(solveChallenge(html.replace("/answers/", "https://evil.example/"), "https://www.reddit.com/answers/"), null);
  assert.equal(solveChallenge("<html>no challenge</html>", "https://www.reddit.com/answers/"), null);
});
