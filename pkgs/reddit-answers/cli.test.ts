import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import { parseArguments, run } from "./cli.ts";
import { redact } from "./redact.ts";
import type { Dependencies } from "./cli.ts";

function field(value: unknown, ...path: readonly (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    const next: unknown = Reflect.get(current, key);
    current = next;
  }
  return current;
}

function parse(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}

const csrf = "c5rfc5rfc5rfc5rf0001";
function fakeJwt(subject: string): string {
  const part = (text: string): string => Buffer.from(text).toString("base64url");
  return [part(JSON.stringify({ alg: "none" })), part(JSON.stringify({ sub: subject })), part("not-a-signature")].join(".");
}

const tokenV2 = fakeJwt("test-token-v2-cookie");
const loid = "000000000loidvalue0001";
const bearer = fakeJwt("test-bearer-token");
const secrets = [csrf, tokenV2, loid, bearer];
const uuid = "11111111-2222-4333-8444-555555555555";

const challenge = `<html><script>document.addEventListener("DOMContentLoaded",async function(){var e=document.forms[0],n=(0,await(async e=>e+e)("deadbeef12345678"));e.elements.namedItem("solution").value=n,e.requestSubmit()})</script>
<form hidden method="GET" action="/answers/"><input type="hidden" name="solution" /><input type="hidden" name="js_challenge" value="1"/><input type="hidden" name="jsc_token" value="abc"/><input type="hidden" name="jsc_orig_r" value=""/></form></html>`;

function sse(...events: [string, unknown][]): string {
  return events.map(([event, data], index) => `id: ${index + 1}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const answerStream = sse(
  ["userQuota", { queriesRemaining: 29, timeUntilResetSeconds: 3600 }],
  ["patch", [{ op: "replace", path: "", value: { comments: [], followUps: [], posts: [], richtext: { document: [{ e: "ra:reasoning", c: [] }] } } }]],
  [
    "patch",
    [
      { op: "replace", path: "/posts", value: [{ ID: "t3_aaa111" }, { ID: "t3_bbb222" }] },
      { op: "replace", path: "/followUps", value: [{ query: "widget A vs widget C" }] },
      { op: "add", path: "/subreddits", value: [{ ID: "t5_w1" }] },
      {
        op: "replace",
        path: "/richtext/document",
        value: [
          { e: "par", c: [{ e: "text", t: "Most people pick widget A." }] },
          {
            e: "par",
            c: [
              { e: "text", t: "It lasts for years. " },
              { e: "link", t: '"Mine is ten years old."', u: "https://www.reddit.com/r/widgets/comments/aaa111/comment/ccc333/" },
              { e: "ra:source", id: "t1_ccc333", subreddit_name: "r/widgets", type: "comment", c: [] },
            ],
          },
        ],
      },
    ],
  ],
  ["success", {}],
);

function card(id: string, title: string, sub: string): string {
  const context = JSON.stringify({ post: { id, title, url: `/r/${sub}/comments/${id.slice(3)}/slug/`, score: 5, number_comments: 3 }, subreddit: { name: sub } });
  return `<ac-track data-faceplate-tracking-context="${context.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></ac-track>`;
}

interface Call {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
}

type Route = (call: Call) => Response | undefined;

function fakeFetch(calls: Call[], overrides: Partial<Record<string, Route>> = {}): Dependencies["fetch"] {
  const routes: Record<string, Route> = {
    page: (call) => {
      if (call.url === "https://www.reddit.com/answers/") {
        return new Response(challenge, { headers: [["set-cookie", "edgebucket=edge1; Path=/"]] });
      }
      const url = new URL(call.url);
      assert.equal(url.searchParams.get("solution"), "deadbeef12345678deadbeef12345678");
      assert.equal(url.searchParams.get("jsc_token"), "abc");
      assert.match(call.headers["cookie"] ?? "", /edgebucket=edge1/u);
      return new Response("<html>real page</html>", {
        headers: [
          ["set-cookie", `loid=${loid}; Path=/`],
          ["set-cookie", `csrf_token=${csrf}; Path=/`],
          ["set-cookie", `token_v2=${tokenV2}; Path=/`],
        ],
      });
    },
    token: (call) => {
      assert.deepEqual(JSON.parse(call.body ?? ""), { csrf_token: csrf });
      assert.match(call.headers["cookie"] ?? "", new RegExp(`csrf_token=${csrf}`, "u"));
      return Response.json({ token: bearer, expires: 1 });
    },
    answers: (call) => {
      assert.equal(call.url, `https://answers.reddit.com/v1/answers/${uuid}`);
      assert.equal(call.headers["authorization"], `Bearer ${bearer}`);
      assert.equal(call.headers["cookie"], undefined);
      const body = parse(call.body ?? "");
      assert.equal(field(body, "query"), "which widget lasts longest");
      assert.equal(field(body, "format"), "RTJSON");
      assert.equal(field(body, "correlationId"), `${uuid}__2026-12-05T12:00:00.000Z`);
      return new Response(answerStream, { headers: { "content-type": "text/event-stream" } });
    },
    threads: (call) => {
      assert.ok(call.url.startsWith("https://www.reddit.com/svc/shreddit/guides-recommended-posts/"));
      assert.deepEqual(JSON.parse(decodeURIComponent(call.url.split("/").at(-1)?.split("?")[0] ?? "")), ["t3_aaa111", "t3_bbb222"]);
      return new Response(`<div>${card("t3_aaa111", "Best widget?", "widgets")}</div>`, { headers: { "content-type": "text/html" } });
    },
  };
  return async (input, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const call = { method: init.method ?? "GET", url: input, headers, body: typeof init.body === "string" ? init.body : null };
    calls.push(call);
    const name = input.startsWith("https://answers.reddit.com/")
      ? "answers"
      : input.includes("/svc/shreddit/token")
        ? "token"
        : input.includes("guides-recommended-posts")
          ? "threads"
          : "page";
    const response = (overrides[name] ?? routes[name])?.(call);
    if (response === undefined) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    await tick();
    return response;
  };
}

async function deps(
  calls: Call[],
  overrides: Partial<Record<string, Route>> = {},
  sleeps: number[] = [],
  extra: Partial<Dependencies> = {},
): Promise<Dependencies> {
  return {
    fetch: fakeFetch(calls, overrides),
    now: () => Date.parse("2026-12-05T12:00:00Z"),
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      await tick();
      signal.throwIfAborted();
    },
    deadline: (ms) => AbortSignal.timeout(ms),
    uuid: () => uuid,
    stateDir: await mkdtemp(join(tmpdir(), "reddit-answers-test-")),
    ...extra,
  };
}

function assertNoSecrets(...outputs: string[]): void {
  for (const output of outputs) for (const secret of secrets) assert.ok(!output.includes(secret), "output leaked a secret");
}

await test("prints the answer with inline citations, then cited threads and follow-ups", async () => {
  const calls: Call[] = [];
  const result = await run(["which", "widget", "lasts", "longest"], await deps(calls));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `Most people pick widget A.

It lasts for years. "Mine is ten years old." [r/widgets https://www.reddit.com/r/widgets/comments/aaa111/comment/ccc333/]

Cited threads:
1. Best widget? (r/widgets, 5 points, 3 comments)
   https://www.reddit.com/r/widgets/comments/aaa111/slug/
2. t3_bbb222
   https://www.reddit.com/comments/bbb222/

Suggested follow-ups:
- widget A vs widget C
`,
  );
  assert.equal(result.stderr, "");
  assert.deepEqual(calls.map((call) => `${call.method} ${new URL(call.url).host}${new URL(call.url).pathname.split("/").slice(0, 4).join("/")}`), [
    "GET www.reddit.com/answers/",
    "GET www.reddit.com/answers/",
    "POST www.reddit.com/svc/shreddit/token",
    `POST answers.reddit.com/v1/answers/${uuid}`,
    "GET www.reddit.com/svc/shreddit/guides-recommended-posts",
  ]);
});

await test("--json gives the structured result including followUps and the raw state", async () => {
  const result = await run(["--json", "which widget lasts longest"], await deps([]));
  assert.equal(result.status, 0, result.stderr);
  const json = parse(result.stdout);
  assert.equal(field(json, "query"), "which widget lasts longest");
  assert.deepEqual(field(json, "followUps"), ["widget A vs widget C"]);
  assert.deepEqual(field(json, "subreddits"), ["t5_w1"]);
  assert.deepEqual(field(json, "quota"), { queriesRemaining: 29, timeUntilResetSeconds: 3600 });
  assert.equal(field(json, "citations", 0, "subreddit"), "r/widgets");
  assert.equal(field(json, "threads", 0, "title"), "Best widget?");
  assert.deepEqual(field(json, "state", "posts"), [{ ID: "t3_aaa111" }, { ID: "t3_bbb222" }]);
  assertNoSecrets(result.stdout, result.stderr);
});

await test("a refused token request fails clearly and suggests keyword search", async () => {
  const result = await run(["which widget lasts longest"], await deps([], { token: () => new Response("Blocked", { status: 403 }) }));
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Requesting an anonymous token was refused with HTTP 403/u);
  assert.match(result.stderr, /last30days/u);
  assert.match(result.stderr, /https:\/\/www\.reddit\.com\/search\/\?q=which%20widget%20lasts%20longest/u);
  assertNoSecrets(result.stderr);
});

await test("server error text is redacted before it is printed", async () => {
  const result = await run(
    ["--json", "which widget lasts longest"],
    await deps([], {
      answers: () =>
        new Response(sse(["error", { message: `bad token ${bearer} for loid=${loid}; csrf ${csrf}` }]), {
          headers: { "content-type": "text/event-stream" },
        }),
    }),
  );
  assert.equal(result.status, 1);
  assert.equal(field(parse(result.stdout), "error", "kind"), "answer_error");
  assert.match(result.stderr, /<redacted>/u);
  assertNoSecrets(result.stdout, result.stderr);
});

await test("a long opaque token and a rotated cookie echoed by the server are fully redacted", async () => {
  const opaque = `opaque_${"Zq9x".repeat(62)}`;
  const rotated = "rotatedloidvalue000002";
  const result = await run(
    ["--json", "which widget lasts longest"],
    await deps([], {
      token: () =>
        new Response(JSON.stringify({ token: opaque, expires: 1 }), {
          headers: [
            ["content-type", "application/json"],
            ["set-cookie", `loid=${rotated}; Path=/`],
          ],
        }),
      answers: () =>
        new Response(sse(["error", { message: `rejected ${opaque} (previous session ${loid}, now ${rotated})` }]), {
          headers: { "content-type": "text/event-stream" },
        }),
    }),
  );
  assert.ok(opaque.length >= 240);
  assert.equal(result.status, 1);
  assert.equal(field(parse(result.stdout), "error", "kind"), "answer_error");
  for (const output of [result.stdout, result.stderr]) {
    assert.ok(!output.includes(opaque.slice(0, 16)), "output leaked the opaque token's prefix");
    assert.ok(!output.includes(loid) && !output.includes(rotated), "output leaked a cookie");
  }
  assert.match(result.stderr, /rejected <redacted> \(previous session <redacted>, now <redacted>\)/u);
});

await test("an unknown event in an otherwise valid answer is reported as an API change", async () => {
  const withUnknown = answerStream.replace("event: success", "event: frobnicate\ndata: {}\n\nevent: success");
  const result = await run(
    ["--json", "which widget lasts longest"],
    await deps([], { answers: () => new Response(withUnknown, { headers: { "content-type": "text/event-stream" } }) }),
  );
  assert.equal(result.status, 1);
  assert.equal(field(parse(result.stdout), "error", "kind"), "changed");
  assert.match(result.stderr, /unknown "frobnicate" event/u);
});

await test("the timeout cancels the pacing sleep and lock polling before any request", async () => {
  const timedOut = (): DOMException => new DOMException("The operation timed out.", "TimeoutError");
  for (const setup of ["pacing", "lock", "expired"] as const) {
    const calls: Call[] = [];
    const controller = new AbortController();
    const d = await deps(calls, {}, [], {
      deadline: () => controller.signal,
      sleep: async (_ms, signal) => {
        await tick();
        controller.abort(timedOut());
        signal.throwIfAborted();
      },
    });
    const earlier = `${d.now() - 4000}\n`;
    await writeFile(join(d.stateDir, "last-request"), earlier);
    if (setup === "lock") await mkdir(join(d.stateDir, "lock"));
    if (setup === "expired") controller.abort(timedOut());
    const result = await run(["--json", "which widget lasts longest"], d);
    assert.equal(result.status, 1, setup);
    assert.equal(field(parse(result.stdout), "error", "kind"), "timeout", setup);
    assert.deepEqual(calls, [], setup);
    assert.equal(await readFile(join(d.stateDir, "last-request"), "utf8"), earlier, setup);
  }
});

await test("a CAPTCHA wall is reported as a challenge failure", async () => {
  const captcha = () => new Response('<div class="g-recaptcha"></div>Prove your humanity');
  const result = await run(["--json", "which widget lasts longest"], await deps([], { page: captcha }));
  assert.equal(result.status, 1);
  assert.equal(field(parse(result.stdout), "error", "kind"), "challenge");
  assert.match(result.stderr, /CAPTCHA/u);
});

await test("rate limiting, network failures and API changes map to distinct kinds", async () => {
  const cases: [Partial<Record<string, Route>>, string][] = [
    [{ answers: () => new Response("", { status: 429 }) }, "rate_limited"],
    [{ answers: () => undefined }, "network"],
    [{ answers: () => new Response("{}", { headers: { "content-type": "application/json" } }) }, "changed"],
    [{ token: () => Response.json({ nope: true }) }, "changed"],
    [{ answers: () => new Response(sse(["userQuota", { queriesRemaining: 0 }]), { headers: { "content-type": "text/event-stream" } }) }, "quota"],
  ];
  for (const [override, kind] of cases) {
    const result = await run(["--json", "which widget lasts longest"], await deps([], override));
    assert.equal(result.status, 1);
    assert.equal(field(parse(result.stdout), "error", "kind"), kind);
    assertNoSecrets(result.stdout, result.stderr);
  }
});

await test("a failed thread lookup still prints the answer with a warning", async () => {
  const result = await run(["which widget lasts longest"], await deps([], { threads: () => new Response("", { status: 500 }) }));
  assert.equal(result.status, 0);
  assert.match(result.stdout, /2\. t3_bbb222\n {3}https:\/\/www\.reddit\.com\/comments\/bbb222\//u);
  assert.match(result.stderr, /warning: could not look up thread titles/u);
});

await test("calls are spaced at least ten seconds apart", async () => {
  const sleeps: number[] = [];
  const d = await deps([], {}, sleeps);
  await writeFile(join(d.stateDir, "last-request"), `${d.now() - 4000}\n`);
  const result = await run(["which widget lasts longest"], d);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(sleeps, [6000]);
  const again = await run(["which widget lasts longest"], d);
  assert.equal(again.status, 0);
  assert.deepEqual(sleeps, [6000, 10000]);
});

await test("argument parsing", async () => {
  assert.deepEqual(parseArguments(["--timeout=30", "a", " b ", "--", "--json"]), { question: "a b --json", json: false, timeout: 30 });
  assert.equal(parseArguments(["-h"]), "help");
  for (const argv of [[], ["hi"], ["--timeout", "5", "question"], ["--bogus", "question"], ["--timeout"]]) {
    const result = await run(argv, await deps([]));
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /^usage: reddit-answers/u);
  }
  assert.equal((await run(["--help"], await deps([]))).status, 0);
});

await test("redact removes known secrets and token-shaped values", () => {
  assert.equal(redact(`a ${bearer} b`, []), "a <redacted> b");
  assert.equal(redact("cookie: token_v2=abc; loid=def", []), "cookie: token_v2=<redacted>; loid=<redacted>");
  assert.equal(redact("Authorization: Bearer xyz", []), "Authorization: Bearer <redacted>");
  assert.equal(redact("value secretvalue123 here", ["secretvalue123"]), "value <redacted> here");
});
