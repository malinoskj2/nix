import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { paced } from "./pace.ts";
import { redact } from "./redact.ts";
import { solveChallenge } from "./session.ts";

async function tick(value: string): Promise<string> {
  await Promise.resolve();
  return value;
}

const page = "https://www.reddit.com/";

await test("solveChallenge doubles the seed and keeps the form's hidden inputs", () => {
  const html = `<script>e.elements.namedItem("solution").value=n,await(async e=>e+e)("0a1b2c3d4e5f6789")</script>
    <form hidden method="GET" action="/answers/"><input type="hidden" name="solution" />
    <input type="hidden" name="js_challenge" value="1"/><input type="hidden" name="jsc_orig_r" value=""/></form>`;
  const url = solveChallenge(html, page);
  assert.equal(url?.href, "https://www.reddit.com/answers/?js_challenge=1&jsc_orig_r=&solution=0a1b2c3d4e5f67890a1b2c3d4e5f6789");
  assert.equal(solveChallenge(html.replace("/answers/", "https://evil.example/"), page), null);
  assert.equal(solveChallenge("<html>no challenge</html>", page), null);
});

await test("redact removes known secrets and token-shaped values", () => {
  assert.equal(redact("a eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0In0.bm90 b", []), "a <redacted> b");
  assert.equal(redact("cookie: token_v2=abc; loid=def", []), "cookie: token_v2=<redacted>; loid=<redacted>");
  assert.equal(redact("Authorization: Bearer xyz", []), "Authorization: Bearer <redacted>");
  assert.equal(redact("value secretvalue123 here", ["secretvalue123"]), "value <redacted> here");
});

await test("calls are spaced apart, and a timeout while waiting stops before the request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reddit-read-test-"));
  const stamp = join(dir, "last-request");
  await writeFile(stamp, "96000\n");
  const sleeps: number[] = [];
  const controller = new AbortController();
  const options = {
    dir,
    gapMs: 10_000,
    now: () => 100_000,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      await Promise.resolve();
    },
    signal: controller.signal,
  };
  assert.equal(await paced(options, async () => tick("done")), "done");
  assert.deepEqual(sleeps, [6000]);
  assert.equal(await readFile(stamp, "utf8"), "100000\n");
  await mkdir(join(dir, "lock"));
  const stopping = {
    ...options,
    now: () => Date.now(),
    sleep: async (_ms: number, signal: AbortSignal) => {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
      await Promise.resolve();
      signal.throwIfAborted();
    },
  };
  await assert.rejects(paced(stopping, async () => tick("sent")), { name: "TimeoutError" });
  assert.equal(await readFile(stamp, "utf8"), "100000\n");
});
