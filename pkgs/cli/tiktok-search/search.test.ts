import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseArguments } from "./arguments.ts";
import { profilePath, searchResponse } from "./browser.ts";
import { parsePayload, reportJson, select, utcIso, videos } from "./records.ts";
import { run } from "./search.ts";

async function cli(args: readonly string[], options: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv }): Promise<{
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./search.ts", import.meta.url)), ...args], options);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => { resolve({ status, stdout, stderr }); });
  });
}

await test("mixed payloads include video cards in both formats and exclude user cards", () => {
  const items = [...videos({
    data: [
      { item: { id: "123", author: { uniqueId: "a" }, video: {}, createTime: 100, stats: { playCount: 200 } } },
      { aweme_info: { aweme_id: "456", author: { unique_id: "b" }, video: {}, create_time: 200, statistics: { digg_count: 20 } } },
      { id: "999", author: { uniqueId: "user-card" } },
    ],
  })];
  assert.deepEqual(items.map((item) => item.id), ["123", "456"]);
  assert.equal(items[1]?.views, null);
  assert.equal(items[0]?.url, "https://www.tiktok.com/@a/video/123");
});

await test("date boundaries are exact and thresholds exclude unknown metrics", () => {
  const items = [
    { id: "99", created_timestamp: 99, views: 1000n, likes: 5n },
    { id: "100", created_timestamp: 100, views: 10n, likes: 5n },
    { id: "150", created_timestamp: 150, views: null, likes: 5n },
    { id: "199", created_timestamp: 199, views: 20n, likes: 5n },
    { id: "200", created_timestamp: 200, views: 1000n, likes: 5n },
  ];
  const filters = { start: 100, end: 200, minViews: 0n, minLikes: 0n, sort: "views" } as const;
  assert.deepEqual(select(items, filters).map((item) => item.id), ["199", "100", "150"]);
  assert.deepEqual(select(items, { ...filters, minViews: 15n }).map((item) => item.id), ["199"]);
});

await test("only search responses for the exact current query count", () => {
  assert.equal(searchResponse("https://www.tiktok.com/api/search/user/preview/?keyword=cat", "cat"), false);
  assert.equal(searchResponse("https://www.tiktok.com/api/search/general/full/?keyword=cat+food", "cat food"), true);
  assert.equal(searchResponse("https://www.tiktok.com/api/search/general/full/?keyword=dog", "cat food"), false);
  assert.equal(searchResponse("https://evil.test/api/search/general/full/?keyword=cat", "cat"), false);
  assert.equal(searchResponse("https://www.tiktok.com/api/search/suggest/?keyword=cat", "cat"), false);
  assert.equal(searchResponse("https://www.tiktok.com./api/search/item/full/?keyword=cat&keyword=dog", "cat"), false);
  assert.equal(searchResponse("https://www.tiktok.com./api/search/item/full/?keyword=&keyword=cat", "cat"), true);
});

await test("unquoted TikTok IDs and engagement counts retain integer precision", () => {
  const payload = parsePayload(`{"id":7280792345908808121,"author":{"uniqueId":"tést!'"},"createTime":100,"video":{},"stats":{"playCount":9007199254740993}}`);
  const [item] = videos(payload);
  assert.equal(item?.id, "7280792345908808121");
  assert.equal(item.url, "https://www.tiktok.com/@t%C3%A9st%21%27/video/7280792345908808121");
  assert.match(reportJson(item), /"views": 9007199254740993/u);
});

await test("CLI accepts inclusive ISO week dates and compact UTC calendar dates", () => {
  const args = parseArguments(["query", "--since=2020-W53-7", "--until=20210103", "--output-dir=out"]);
  assert.notEqual(args, "help");
  if (args === "help") throw new Error("expected collection options");
  assert.equal(args.since, "2021-01-03");
  assert.equal(args.until, "2021-01-03");
  assert.equal(args.end - args.start, 86_400);
});

await test("CLI accepts dash-prefixed positional queries containing a space", () => {
  const args = parseArguments(["- funny cats", "--since=2024-05-01", "--until=2024-05-30", "--output-dir=out"]);
  if (args === "help") throw new Error("expected collection options");
  assert.equal(args.query, "- funny cats");
});

await test("named profile paths use the account home from the system user database", async () => {
  const { username, homedir } = userInfo();
  assert.equal(await profilePath(`~${username}/fixture`), `${homedir}/fixture`);
  await assert.rejects(profilePath("~tiktok-fixture-account-does-not-exist/fixture"), { name: "RuntimeError" });
});

await test("UTC ISO timestamps preserve six-digit microseconds where present", () => {
  assert.equal(utcIso(123.456), "1970-01-01T00:00:00.123456+00:00");
  assert.equal(utcIso(100_000), "1970-01-01T00:01:40+00:00");
});

await test("writes results only inside the output directory reached through a symlink and parent component", async () => {
  const folder = await mkdtemp(join(tmpdir(), "tiktok-output-"));
  try {
    await mkdir(join(folder, "real", "inner"), { recursive: true });
    await mkdir(join(folder, "out"));
    await symlink("real/inner", join(folder, "link"));
    const sentinel = join(folder, "out", "results.json");
    await writeFile(sentinel, "keep existing results\n");

    const result = await run([
      "cats", "--since=2024-05-01", "--until=2024-05-30", "--output-dir", `${folder}/link/../out`,
    ], () => ({ items: [], pages: 1, reason: "search_exhausted", errors: [] }));
    assert.equal(result.status, 0);
    assert.equal(await readFile(sentinel, "utf8"), "keep existing results\n");
    assert.deepEqual(await readdir(join(folder, "out")), ["results.json"]);
    assert.equal(await readFile(join(folder, "real", "out", "results.json"), "utf8"), result.stdout);
    assert.equal(await readFile(join(folder, "real", "out", "links.txt"), "utf8"), "");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

await test("CLI startup failures produce both files and report only the exception name", async () => {
  const folder = await mkdtemp(join(tmpdir(), "tiktok-cli-"));
  try {
    const output = join(folder, "nested", "out");
    const argv = ["café 🎵", "--since=2024-05-01", "--until=2024-05-30", "--output-dir", output];
    const result = await run(argv, () => { throw new Error("signed browser URL"); });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /"query": "caf\\u00e9 \\ud83c\\udfb5"/u);
    assert.match(result.stdout, /"stop_reason": "browser_start_failed"/u);
    assert.match(result.stdout, /"errors": \[\n *"Error"/u);
    assert.doesNotMatch(result.stdout, /signed browser URL/u);
    assert.deepEqual((await readdir(output)).sort(), ["links.txt", "results.json"]);
    assert.equal(await readFile(join(output, "results.json"), "utf8"), result.stdout);
    assert.equal(await readFile(join(output, "links.txt"), "utf8"), "");
    assert.match((await run(argv)).stderr, /output directory already exists/u);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

await test("CLI escapes nonprintable invalid values and wraps usage to COLUMNS", async () => {
  const input = "bad\x1b\x07\r\t\n\u00a0\u2028\u{E0001}";
  const env = { ...process.env, COLUMNS: "40" };
  const result = await cli(["cats", `--since=${input}`], { env });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^usage: tiktok-search \[-h\]\n {21}--since SINCE\n {21}--until UNTIL\n/u);
  assert.match(result.stderr, /invalid fromisoformat value: 'bad\\x1b\\x07\\r\\t\\n\\xa0\\u2028\\U000e0001'\n$/u);
  const help = await cli(["--help"], { env });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /browser search\nresponses; never replay signed\nrequests\./u);
});

const launchCases = [
  { name: "relative TIKTOK_CHROMIUM", env: { TIKTOK_CHROMIUM: "link/../fixture-chromium" }, profile: ["--profile", "profile"] },
  { name: "relative PATH component", env: { TIKTOK_CHROMIUM: "fixture-chromium", PATH: "link/.." }, profile: ["--profile", "profile"] },
  { name: "XDG_STATE_HOME", env: { TIKTOK_CHROMIUM: "real/fixture-chromium", XDG_STATE_HOME: "link/../state" }, profile: [] },
  { name: "HOME fallback", env: { TIKTOK_CHROMIUM: "real/fixture-chromium", XDG_STATE_HOME: undefined, HOME: "link/../home" }, profile: [] },
] as const;

for (const fixture of launchCases) {
  await test(`${fixture.name} preserves kernel symlink resolution`, async () => {
    const folder = await mkdtemp(join(tmpdir(), "tiktok-launch-"));
    try {
      await mkdir(join(folder, "real", "inner"), { recursive: true });
      await symlink("real/inner", join(folder, "link"));
      for (const side of ["intended", "sibling"] as const) {
        const bin = side === "intended" ? join(folder, "real") : folder;
        const script = `#!${process.execPath}\n` +
          `require('node:fs').writeFileSync(${JSON.stringify(join(folder, side))}, process.argv.find(arg => arg.startsWith('--user-data-dir=')) ?? '');\n` +
          "process.exitCode = 1;\n";
        await writeFile(join(bin, "fixture-chromium"), script, { mode: 0o700 });
      }
      const result = await cli([
        "cats", "--since=2024-05-01", "--until=2024-05-30", "--output-dir=out", "--no-sandbox", ...fixture.profile,
      ], { cwd: folder, env: { ...process.env, ...fixture.env } });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /"stop_reason": "browser_start_failed"/u);
      const profile = fixture.profile.length > 0 ? "profile" : fixture.name === "XDG_STATE_HOME"
        ? "real/state/tiktok-search/browser" : "real/home/.local/state/tiktok-search/browser";
      assert.equal(await readFile(join(folder, "intended"), "utf8"), `--user-data-dir=${join(folder, profile)}`);
      await assert.rejects(readFile(join(folder, "sibling")), { code: "ENOENT" });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
}
