import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { cmdExport } from "./commands.ts";
import { fetchActivities, listDisclosed } from "./hackerone.ts";
import { requestJson } from "./http.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Handler = (url: string, body: any) => Response;

function stubFetch(handler: Handler): { calls: { url: string; body: any }[] } {
  const calls: { url: string; body: any }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    return handler(url, body);
  }) as typeof fetch;
  return { calls };
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });

const fast = { baseDelayMs: 1, maxDelayMs: 2 };

function hacktivityNode(id: number, title = `Report ${id}`) {
  return {
    __typename: "HacktivityDocument",
    _id: String(id),
    severity_rating: "High",
    total_awarded_amount: 100,
    disclosed: true,
    team: { handle: "valve", currency: "usd" },
    report: { _id: String(id), title, url: `https://hackerone.com/reports/${id}`, disclosed_at: "2024-01-01T00:00:00Z" },
  };
}

test("listDisclosed pages through every result", async () => {
  const all = Array.from({ length: 150 }, (_, i) => hacktivityNode(1000 + i));
  const { calls } = stubFetch((_url, body) => {
    const { from, size } = body.variables;
    return json({ data: { search: { total_count: all.length, nodes: all.slice(from, from + size) } } });
  });
  const items = await listDisclosed("valve", fast);
  assert.equal(items.length, 150);
  assert.deepEqual(calls.map((c) => c.body.variables.from), [0, 100]);
  assert.equal(calls[0]!.body.variables.query, "team_handle:valve AND disclosed:true");
});

test("fetchActivities follows cursors", async () => {
  const { calls } = stubFetch((_url, body) => {
    const after = body.variables.after;
    const node = (id: string, at: string) => ({ node: { __typename: "ActivitiesComment", _id: id, message: id, created_at: at } });
    return json({
      data: {
        report: {
          activities: after
            ? { total_count: 2, pageInfo: { hasNextPage: false, endCursor: null }, edges: [node("b", "2024-01-02T00:00:00Z")] }
            : { total_count: 2, pageInfo: { hasNextPage: true, endCursor: "c1" }, edges: [node("a", "2024-01-01T00:00:00Z")] },
        },
      },
    });
  });
  const { activities, total } = await fetchActivities(1, fast);
  assert.equal(total, 2);
  assert.deepEqual(activities.map((a) => a._id), ["a", "b"]);
  assert.deepEqual(calls.map((c) => c.body.variables.after), [null, "c1"]);
});

test("requestJson retries 429 and 5xx but not 404", async () => {
  let n = 0;
  stubFetch(() => (++n === 1 ? json({}, 429, { "Retry-After": "0" }) : n === 2 ? json({}, 503) : json({ ok: true })));
  assert.deepEqual(await requestJson("https://x.invalid/a", {}, fast), { ok: true });
  assert.equal(n, 3);

  n = 0;
  stubFetch(() => {
    n++;
    return json({}, 404);
  });
  await assert.rejects(requestJson("https://x.invalid/b", {}, fast), /HTTP 404/);
  assert.equal(n, 1);
});

test("GraphQL 200 responses with a rate-limit error are retried", async () => {
  let n = 0;
  stubFetch(() =>
    ++n < 3
      ? json({ errors: [{ message: "Rate limit exceeded, slow down" }] })
      : json({ data: { search: { total_count: 1, nodes: [hacktivityNode(1)] } } }),
  );
  assert.equal((await listDisclosed("valve", fast)).length, 1);
  assert.equal(n, 3);

  stubFetch(() => json({ errors: [{ message: "Field 'x' doesn't exist" }] }));
  await assert.rejects(listDisclosed("valve", fast), /GraphQL error: Field 'x'/);
});

test("export skips existing reports, and --force replaces stale .md and .json on a title change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "h1-reports-test-"));
  try {
    await writeFile(join(dir, "1-old-title.md"), "old");
    await writeFile(join(dir, "1-old-title.json"), "{}");
    await writeFile(join(dir, "2-kept.md"), "kept");
    const fetchedReports: string[] = [];
    stubFetch((url, body) => {
      const m = /\/reports\/(\d+)\.json$/.exec(url);
      if (m) {
        fetchedReports.push(m[1]!);
        return json({ id: Number(m[1]), title: `New title ${m[1]}`, visibility: "full", team: { handle: "valve" } });
      }
      if (body.query.includes("search(")) {
        return json({ data: { search: { total_count: 2, nodes: [hacktivityNode(1, "New title 1"), hacktivityNode(2, "Kept")] } } });
      }
      return json({ data: { report: { activities: { total_count: 0, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] } } } });
    });
    const opts = { concurrency: 2, quiet: true, pauseMs: 0 };

    await cmdExport("valve", dir, { ...opts, force: false, json: true }, fast);
    assert.deepEqual(fetchedReports, []);
    assert.deepEqual((await readdir(dir)).sort(), ["1-old-title.json", "1-old-title.md", "2-kept.md", "index.md"]);

    await cmdExport("valve", dir, { ...opts, force: true, json: true }, fast);
    assert.deepEqual(fetchedReports.sort(), ["1", "2"]);
    assert.deepEqual((await readdir(dir)).sort(), ["1-new-title-1.json", "1-new-title-1.md", "2-new-title-2.json", "2-new-title-2.md", "index.md"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
