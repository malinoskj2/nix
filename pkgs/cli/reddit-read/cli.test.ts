import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import { parseArguments, postId, run } from "./cli.ts";
import type { CliResult, Dependencies } from "./cli.ts";
import { BrowserError } from "./firecrawl.ts";
import { ad, comment, listing, moreComments, post, refused, thread } from "./pages.fixture.ts";

const csrf = "c5rfc5rfc5rfc5rf0001";
const loid = "000000000loidvalue0001";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: string | null;
}

interface World {
  readonly calls: Call[];
  readonly rendered: string[];
  readonly sleeps: number[];
  closed: number;
}

type Route = (call: Call) => Response | string | undefined;
type Render = (url: string, attempt: number) => string;

function cookies(): Response {
  return new Response("<shreddit-app></shreddit-app>", {
    headers: [
      ["set-cookie", `csrf_token=${csrf}; Path=/`],
      ["set-cookie", `loid=${loid}; Path=/`],
    ],
  });
}

const noBrowser: Render = () => {
  throw new Error("the fallback must not run");
};

async function cli(argv: readonly string[], route: Route, render: Render = noBrowser): Promise<{ result: CliResult; world: World }> {
  const world: World = { calls: [], rendered: [], sleeps: [], closed: 0 };
  const deps: Dependencies = {
    fetch: async (input, init) => {
      await tick();
      const url = new URL(input);
      const call = { method: init.method ?? "GET", path: `${url.pathname}${url.search}`, body: typeof init.body === "string" ? init.body : null };
      if (call.path === "/answers/") return cookies();
      world.calls.push(call);
      const response = route(call);
      if (response === undefined) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      return typeof response === "string" ? new Response(response) : response;
    },
    now: () => Date.parse("2027-01-01T12:00:00Z"),
    sleep: async (ms, signal) => {
      world.sleeps.push(ms);
      await tick();
      signal.throwIfAborted();
    },
    deadline: (ms) => AbortSignal.timeout(ms),
    browser: async () => {
      await tick();
      return {
        html: async (url) => {
          await tick();
          world.rendered.push(url);
          return render(url, world.rendered.length);
        },
        close: async () => {
          await tick();
          world.closed++;
        },
      };
    },
    stateDir: await mkdtemp(join(tmpdir(), "reddit-read-test-")),
  };
  return { result: await run(argv, deps), world };
}

interface Reply {
  readonly id: string;
  readonly replies: readonly Reply[];
}

interface Output {
  readonly source: string;
  readonly subreddit: string;
  readonly sort: string;
  readonly time: string | null;
  readonly warnings: readonly string[];
  readonly posts: readonly { readonly id: string }[];
  readonly id: string;
  readonly body: string;
  readonly commentCount: number;
  readonly commentsReturned: number;
  readonly comments: readonly Reply[];
  readonly error: { readonly kind: string; readonly message: string };
}

function parse(text: string): Output {
  const output: Output = JSON.parse(text);
  return output;
}

const blocked: Route = () => new Response("Blocked", { status: 403 });
const samplePost = post({ id: "aaa111", comments: 4, body: "<p>Body</p>" });

await test("a listing follows the feed's cursor until the limit, without ads or repeats", async () => {
  const { result, world } = await cli(["subreddit", "r/widgets", "--sort", "top", "--time", "week", "--limit", "3", "--json"], ({ path }) =>
    path.startsWith("/svc/")
      ? listing([post({ id: "a1" }), ad, post({ id: "a2" }), post({ id: "a3" }), post({ id: "a4" })], "more")
      : listing([post({ id: "a1" }), ad], "next"),
  );
  assert.equal(result.status, 0, result.stderr);
  const json = parse(result.stdout);
  assert.deepEqual([json.source, json.subreddit, json.sort, json.time, json.warnings], ["direct", "widgets", "top", "week", []]);
  assert.deepEqual(json.posts.map(({ id }) => id), ["a1", "a2", "a3"]);
  assert.deepEqual(world.calls.map(({ path }) => path), ["/r/widgets/top/?t=week", "/svc/shreddit/community-more-posts/hot/?after=next&t=DAY&name=widgets"]);
  assert.deepEqual(world.sleeps, [1000]);
});

await test("a post loads top-level comments before deeper replies and nests them", async () => {
  const { result, world } = await cli(["post", "https://www.reddit.com/r/widgets/comments/aaa111/slug/", "--sort", "top", "--limit", "3", "--json"], ({ path, body }) => {
    if (!path.startsWith("/svc/")) {
      return thread(samplePost, comment("c1", null, "first", moreComments("startingDepth=1", "deep=")) + moreComments("top-level=1", "top="));
    }
    return new URLSearchParams(body ?? "").get("cursor") === "top=" ? comment("c3", null, "third") : comment("c2", "c1", "reply");
  });
  assert.equal(result.status, 0, result.stderr);
  const json = parse(result.stdout);
  assert.deepEqual([json.id, json.body, json.commentCount, json.commentsReturned], ["aaa111", "Body", 4, 3]);
  assert.deepEqual(json.comments.map((root) => [root.id, root.replies.map(({ id }) => id)]), [["c1", ["c2"]], ["c3", []]]);
  assert.match(result.stderr, /returned 3 of the 4 comments/u);
  assert.deepEqual(world.calls.map(({ method, path }) => `${method} ${path}`), [
    "GET /comments/aaa111/?sort=top",
    "POST /svc/shreddit/more-comments/widgets/t3_aaa111?top-level=1",
    "POST /svc/shreddit/more-comments/widgets/t3_aaa111?startingDepth=1",
  ]);
  assert.equal(new URLSearchParams(world.calls[1]?.body ?? "").get("csrf_token"), csrf);
});

await test("a stub page is followed to the canonical URL with the same sort", async () => {
  const { result, world } = await cli(["post", "aaa111"], ({ path }) =>
    path.startsWith("/comments/")
      ? `<shreddit-app><div id="canonical-url-updater" value="https://www.reddit.com/r/widgets/comments/aaa111/slug/"></div></shreddit-app>`
      : thread(samplePost, comment("c1", null, "first")),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(world.calls[1]?.path, "/r/widgets/comments/aaa111/slug/?sort=confidence");
  assert.match(result.stdout, /^Post aaa111\nr\/widgets · u\/alice · 17 points · 4 comments/u);
  assert.match(result.stdout, /u\/bob · 4 points · .*\/comment\/c1\/\nfirst/u);
});

await test("public text that looks like a credential keeps the JSON valid, and session values never appear", async () => {
  const body = `<p>use a bearer token</p><p>csrf_token=abc ${loid}</p>`;
  const { result } = await cli(["post", "aaa111", "--json"], () => thread(post({ id: "aaa111", comments: 0, body }), ""));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parse(result.stdout).body, "use a bearer token\n\ncsrf_token=abc <redacted>");
});

await test("a refused request falls back to the local browser, retrying one bad page", async () => {
  const { result, world } = await cli(["subreddit", "widgets", "--json"], blocked, (_url, attempt) => (attempt === 1 ? "<html>nope</html>" : listing([post({ id: "a1" })], "next")));
  assert.equal(result.status, 0, result.stderr);
  const json = parse(result.stdout);
  assert.deepEqual([json.source, json.posts.length], ["firecrawl", 1]);
  assert.match(json.warnings[0] ?? "", /one page/u);
  assert.deepEqual(world.rendered, ["https://www.reddit.com/r/widgets/hot/", "https://www.reddit.com/r/widgets/hot/"]);
  assert.equal(world.closed, 1);
});

await test("a rendered post without its comments fails validation twice, then reports both failures", async () => {
  const { result, world } = await cli(["post", "aaa111", "--json"], blocked, () => thread(samplePost, ""));
  assert.equal(result.status, 1);
  const { error } = parse(result.stdout);
  assert.equal(error.kind, "fallback_failed");
  assert.match(error.message, /HTTP 403 \(blocked\).*counts 4 comments/u);
  assert.deepEqual([world.rendered.length, world.closed], [2, 1]);
});

await test("a browser that cannot render is a fallback failure", async () => {
  const { result } = await cli(["post", "aaa111", "--json"], blocked, () => {
    throw new BrowserError("local Chrome could not render it");
  });
  assert.equal(parse(result.stdout).error.kind, "fallback_failed");
  assert.match(result.stderr, /could not render it/u);
});

for (const { name, route, kind, args = [] } of [
  { name: "--fallback never keeps the direct error", route: blocked, kind: "blocked", args: ["--fallback", "never"] },
  { name: "rate limiting never starts the browser", route: () => new Response("", { status: 429 }), kind: "rate_limited" },
  { name: "a network failure never starts the browser", route: () => undefined, kind: "network" },
  { name: "HTTP 404 is not found", route: () => new Response("", { status: 404 }), kind: "not_found" },
  { name: "a refusal page is not found", route: () => refused("Page not found"), kind: "not_found" },
  { name: "a subreddit page without its header or posts is not found", route: () => "<shreddit-app></shreddit-app>", kind: "not_found" },
  { name: "a CAPTCHA is a challenge", route: () => "<html>Prove your humanity</html>", kind: "challenge", args: ["--fallback", "never"] },
  { name: "an unknown page means Reddit changed", route: () => "<html></html>", kind: "changed", args: ["--fallback", "never"] },
] satisfies { name: string; route: Route; kind: string; args?: string[] }[]) {
  await test(name, async () => {
    const { result } = await cli(["subreddit", "widgets", "--json", ...args], route);
    assert.equal(result.status, 1);
    assert.equal(parse(result.stdout).error.kind, kind);
    assert.ok(result.stderr.startsWith(`reddit-read: ${kind}: `));
  });
}

await test("a later page failing keeps a full first page and says so", async () => {
  const posts = Array.from({ length: 25 }, (_, index) => post({ id: `a${index}` }));
  const { result } = await cli(["subreddit", "widgets", "--limit", "50", "--json"], ({ path }) => (path.startsWith("/svc/") ? new Response("", { status: 429 }) : listing(posts, "next")));
  assert.equal(result.status, 0);
  assert.equal(parse(result.stdout).posts.length, 25);
  assert.match(result.stderr, /stopped early.*429/u);
});

await test("post links and IDs all give the post ID", () => {
  for (const value of [
    "1YXylna",
    "t3_1yxylna",
    "https://www.reddit.com/r/rust/comments/1yxylna/some_slug/?sort=top",
    "https://old.reddit.com/r/rust/comments/1yxylna/comment/19uxzqb/",
    "https://www.reddit.com/comments/1yxylna",
    "/r/rust/comments/1yxylna/",
    "https://redd.it/1yxylna",
  ]) assert.equal(postId(value), "1yxylna");
});

await test("arguments have defaults and bad ones exit 2 before any request", async () => {
  assert.deepEqual(parseArguments(["subreddit", "/r/rust/"]), {
    json: false,
    fallback: true,
    timeout: 120,
    command: { kind: "subreddit", request: { name: "rust", sort: "hot", time: null, limit: 25 } },
  });
  for (const argv of [
    [],
    ["subreddit"],
    ["subreddit", "a b"],
    ["subreddit", "rust", "--time", "week"],
    ["subreddit", "rust", "--limit", "0"],
    ["subreddit", "rust", "--sort", "best"],
    ["post", "https://example.org/comments/abc/"],
    ["post", "abc", "--time", "day"],
    ["post", "abc", "--nope"],
  ]) {
    const { result, world } = await cli(argv, blocked);
    assert.equal(result.status, 2, argv.join(" "));
    assert.equal(world.calls.length, 0);
  }
});
