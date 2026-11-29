import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { chromium } from "playwright-core";

import { parseArguments } from "./arguments.ts";
import { collect } from "./browser.ts";
import { run } from "./search.ts";

// eslint-disable-next-line @typescript-eslint/strict-void-return -- execFile supplies a custom promisifier for stdout and stderr.
const exec = promisify(execFile);

function item(id: number): object {
  return { id: String(id), author: { uniqueId: "fixture" }, createTime: 100, video: {}, stats: { playCount: 500 } };
}

interface Fixture {
  readonly responses: readonly (readonly [number, object])[];
  readonly reason: string;
  readonly ids: readonly string[];
  readonly pages: number;
  readonly login?: true;
}

const cases: readonly Fixture[] = [
  { responses: [[200, { data: [item(1)], has_more: 1 }], [200, { data: [item(1), item(2)], has_more: 0 }]], reason: "search_exhausted", ids: ["1", "2"], pages: 2 },
  { responses: [[200, { data: [item(1)], has_more: 1 }]], reason: "repeated_page", ids: ["1"], pages: 2 },
  { responses: [[403, {}]], reason: "http_403", ids: [], pages: 0 },
  { responses: [], reason: "login_required", ids: [], pages: 0, login: true },
  { responses: [[200, { unexpected: [] }]], reason: "unsupported_search_response", ids: [], pages: 0 },
];

for (const fixture of cases) {
  await test(fixture.reason, async () => {
    const folder = await mkdtemp(join(tmpdir(), "tiktok-fixture-"));
    try {
      const output = join(folder, "out");
      const browser: Pick<typeof chromium, "launchPersistentContext"> = {
        async launchPersistentContext(profile, options) {
          const context = await chromium.launchPersistentContext(profile, options);
          const sequence = fixture.responses.values();
          let last: (typeof fixture.responses)[number] = [500, {}];
          try {
            await context.route("**/*", async (route) => {
              const url = new URL(route.request().url());
              if (url.pathname === "/api/search/general/full/") {
                last = sequence.next().value ?? last;
                await route.fulfill({ status: last[0], json: last[1] });
              } else if (url.pathname === "/search") {
                const html = fixture.login
                  ? "<p>Log in to search for popular content</p>"
                  : `<body style="height:20000px"><script>
                      function get(){fetch('/api/search/general/full/?keyword=test')}
                      get(); addEventListener('wheel',get);
                    </script></body>`;
                await route.fulfill({ contentType: "text/html", body: html });
              } else {
                await route.abort();
              }
            });
            return context;
          } catch (error) {
            await context.close();
            throw error;
          }
        },
      };

      const argv = [
        "test", "--since=1970-01-01", "--until=1970-01-01", "--no-sandbox",
        "--max-pages=5", "--max-videos=10", "--timeout=30", "--profile", join(folder, "profile"), "--output-dir", output,
      ];
      const args = parseArguments(argv);
      if (args === "help") throw new Error("expected collection options");
      const collection = await collect(args, browser);
      assert.equal(collection.reason, fixture.reason);
      assert.equal(collection.pages, fixture.pages);
      assert.deepEqual(collection.items.map((video) => video.id), fixture.ids);
      assert.deepEqual(collection.errors, []);

      const result = await run(argv, () => collection);
      assert.equal(result.status, fixture.pages > 0 ? 0 : 2);
      assert.match(result.stdout, new RegExp(`"stop_reason": "${fixture.reason}"`, "u"));
      assert.equal(await readFile(join(output, "results.json"), "utf8"), result.stdout);
      assert.equal(
        await readFile(join(output, "links.txt"), "utf8"),
        [...fixture.ids].reverse().map((id) => `https://www.tiktok.com/@fixture/video/${id}\n`).join(""),
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
}

await test("a 429 stops collection with partial results while an earlier 200 body is unfinished", async () => {
  const folder = await mkdtemp(join(tmpdir(), "tiktok-access-stop-"));
  try {
    const cert = join(folder, "cert.pem");
    const key = join(folder, "key.pem");
    await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-noenc", "-subj", "/CN=www.tiktok.com", "-out", cert, "-keyout", key]);
    const requests: string[] = [];
    const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, (request, response) => {
      const url = new URL(request.url ?? "/", "https://www.tiktok.com");
      if (url.pathname === "/search") {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(`<body style="height:20000px"><script>
          const api = '/api/search/general/full/?keyword=test';
          fetch(api).then(response => response.json()).then(() => {
            addEventListener('wheel', () => {
              fetch(api + '&phase=pending').then(() => fetch(api + '&phase=blocked'));
            }, {once: true});
          });
        </script></body>`);
        return;
      }
      if (url.pathname !== "/api/search/general/full/") {
        response.writeHead(404).end();
        return;
      }
      const phase = url.searchParams.get("phase") ?? "complete";
      requests.push(phase);
      if (phase === "blocked") {
        response.writeHead(429).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      if (phase === "pending") response.write('{"data":');
      else response.end(JSON.stringify({ data: [item(1)], has_more: 1 }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("expected a loopback port");
      const browser: Pick<typeof chromium, "launchPersistentContext"> = {
        async launchPersistentContext(profile, options) {
          return chromium.launchPersistentContext(profile, {
            ...options,
            args: ["--no-proxy-server", `--host-resolver-rules=MAP www.tiktok.com 127.0.0.1:${address.port}, MAP * ~NOTFOUND`],
            ignoreHTTPSErrors: true,
          });
        },
      };
      const output = join(folder, "out");
      const result = await run([
        "test", "--since=1970-01-01", "--until=1970-01-01", "--no-sandbox", "--timeout=10", "--max-pages=2",
        "--profile", join(folder, "profile"), "--output-dir", output,
      ], async (options) => collect(options, browser));
      assert.deepEqual(requests, ["complete", "pending", "blocked"]);
      assert.equal(result.status, 2);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /"stop_reason": "http_429"/u);
      assert.match(result.stdout, /"responses": 1/u);
      assert.equal(await readFile(join(output, "results.json"), "utf8"), result.stdout);
      assert.equal(await readFile(join(output, "links.txt"), "utf8"), "https://www.tiktok.com/@fixture/video/1\n");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
