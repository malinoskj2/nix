import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { BrowserError, rawHtmlOf, startFirecrawl } from "./firecrawl.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.equal(error instanceof Error && "code" in error ? error.code : undefined, "ESRCH");
    return false;
  }
}

await test("the service runs with the cloud off and leaves nothing behind", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reddit-read-test-"));
  const record = join(directory, "record.json");
  const binary = join(directory, "firecrawl-local");
  await writeFile(binary, `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dirname, "firecrawl.fixture.ts")} "$@"\n`);
  await chmod(binary, 0o700);
  const env = { ...process.env, REDDIT_READ_FIRECRAWL: binary, FAKE_RECORD: record, FIRECRAWL_API_KEY: "must-not-pass" };
  const browser = await startFirecrawl(AbortSignal.timeout(20_000), env);
  const seen = JSON.parse(await readFile(record, "utf8"));
  assert.equal(await browser.html("https://www.reddit.com/"), "<p>rendered</p>");
  assert.deepEqual([seen.cloud, seen.key], ["off", null]);
  await browser.close();
  await assert.rejects(stat(seen.home), { code: "ENOENT" });
  for (let attempt = 0; attempt < 50 && alive(seen.helper); attempt++) await sleep(20);
  assert.equal(alive(seen.helper), false);
});

await test("a build without the binary and a binary that exits both fail by name", async () => {
  await assert.rejects(startFirecrawl(AbortSignal.timeout(1000), {}), BrowserError);
  const env = { ...process.env, REDDIT_READ_FIRECRAWL: "/nonexistent" };
  await assert.rejects(startFirecrawl(AbortSignal.timeout(20_000), env), /exited while starting/u);
});

await test("unsuccessful, warned and empty scrapes are rejected", () => {
  assert.equal(rawHtmlOf({ success: true, data: { rawHtml: "<p>" } }), "<p>");
  assert.throws(() => rawHtmlOf({ success: false, error: "could not render it" }), /could not render it/u);
  assert.throws(() => rawHtmlOf({ success: true, data: { rawHtml: "<p>", warning: "blocked page" } }), /blocked page/u);
  assert.throws(() => rawHtmlOf({ success: true, data: { markdown: "x" } }), BrowserError);
  assert.throws(() => rawHtmlOf("nope"), BrowserError);
});
