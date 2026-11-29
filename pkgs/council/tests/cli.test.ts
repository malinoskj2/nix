import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agentName, fixture, promptText } from "./fixture.ts";

const record = String.raw`
const fs = require('node:fs');
const member = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
fs.writeFileSync(member + '-argv', args.join('\0'));
fs.writeFileSync(member + '-stdin', fs.readFileSync(0));
fs.writeFileSync(member + '-claudecode', process.env.CLAUDECODE ?? '<unset>');
`;

const codex = `${record}
fs.writeFileSync(args[args.indexOf('-o') + 1], 'codex finding');
console.log('codex progress noise');
`;

const claude = `${record}console.log('claude finding');`;

const gemini = `
const event = (value) => console.log(JSON.stringify(value));
const success = (response) => event({ event: 'result', result: { status: 'SUCCESS', response } });
`;

const agy = `${record}${gemini}success('gemini finding');`;
const authPrompt = "Authentication required. Please visit the URL to log in:";
const sleep = "setTimeout(() => {}, 30_000);";

async function capturedArgs(root: string, name: string): Promise<string[]> {
  return (await readFile(join(root, `${name}-argv`), "utf8")).split("\u0000");
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv.at(index + 1);
}

await test("all members receive the pinned read-only command and literal prompt", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", codex);
  await f.backend("claude", claude);
  await f.backend("agy", agy);
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr || result.stdout);

  const codexArgs = await capturedArgs(f.root, "codex");
  assert.equal(flagValue(codexArgs, "--model"), "gpt-6.2-sol");
  assert.ok(codexArgs.includes('model_reasoning_effort="medium"'));
  assert.equal(flagValue(codexArgs, "--sandbox"), "read-only");

  const claudeArgs = await capturedArgs(f.root, "claude");
  assert.equal(flagValue(claudeArgs, "--model"), "claude-opus-5-5");
  assert.equal(flagValue(claudeArgs, "--effort"), "medium");
  assert.equal(flagValue(claudeArgs, "--permission-mode"), "plan");
  assert.equal(flagValue(claudeArgs, "--tools"), "Read,Grep,Glob");
  assert.equal(await readFile(join(f.root, "claude-claudecode"), "utf8"), "<unset>");

  const agyArgs = await capturedArgs(f.root, "agy");
  assert.equal(flagValue(agyArgs, "--model"), "gemini-4-neon-high");
  assert.equal(flagValue(agyArgs, "--agent"), "council-member-7c41e9");
  assert.match(await readFile(join(f.agentDir, agentName), "utf8"), /^tools: \[read_file\]$/mu);
  const inline = agyArgs.at(-1);
  assert.ok(inline?.startsWith("-p=") && inline.includes(promptText));

  for (const member of ["codex", "claude"]) {
    const stdin = await readFile(join(f.root, `${member}-stdin`), "utf8");
    assert.ok(stdin.includes(promptText) && stdin.includes("+++ b"));
  }
  assert.equal(await readFile(join(f.root, "agy-stdin"), "utf8"), "");
  assert.ok(![...codexArgs, ...claudeArgs, ...agyArgs].some((arg) => /fable/iu.test(arg)));
  assert.ok(!(await readdir(f.root)).includes("SHOULD_NOT_EXIST"));
  for (const finding of ["codex finding", "claude finding", "gemini finding"]) assert.ok(result.stdout.includes(finding));
  assert.ok(result.stdout.includes("## Codex gpt-6.2-sol (medium) (ok)\n\ncodex finding\n"));
  assert.doesNotMatch(result.stdout, /codex progress noise/u);
  assert.match(await readFile(join(f.root, "out/council.md"), "utf8"), /Gemini 4 Neon \(high\): ok/u);
});

await test("one failure and one timeout leave the successful member's answer", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", codex);
  await f.backend("claude", `${record}console.error('quota exhausted'); process.exitCode = 5;`);
  await f.backend("agy", `${record}${sleep}`);
  const result = await f.run(["--timeout", "2"]);
  assert.equal(result.code, 3, result.stderr || result.stdout);
  assert.match(result.stdout, /codex finding/u);
  assert.match(result.stdout, /Claude Opus 5\.5 \(medium\): failed: exit 5/u);
  assert.match(result.stdout, /quota exhausted/u);
  assert.match(result.stdout, /Gemini 4 Neon \(high\): failed: timed out after 2s/u);
});

await test("Gemini timeout retains partial text", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", `${record}${gemini}
    event({ event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: 'half a finding' } });
    ${sleep}
  `);
  const result = await f.run(["--members", "gemini", "--timeout", "2"]);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /Gemini 4 Neon \(high\): failed: timed out after 2s \(partial answer kept\)/u);
  assert.match(result.stdout, /Partial answer/u);
  assert.match(await readFile(join(f.root, "out/gemini.md"), "utf8"), /half a finding/u);
});

await test("Gemini print timeout includes read paths and leaves a margin for cleanup", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", `${record}${gemini}
    const tool = { step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { parameters: { Path: '/repo/a.nix' } } };
    event({ event: 'step_update', step_update: tool });
    event({ event: 'result', result: { status: 'ERROR', error: 'print timeout after 5s' } });
    process.exitCode = 3;
  `);
  const result = await f.run(["--members", "gemini", "--timeout", "20"]);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /Gemini 4 Neon \(high\): failed: timed out after 20s \(partial answer kept\)/u);
  assert.match(await readFile(join(f.root, "out/gemini.md"), "utf8"), /It had read 1 path\(s\): `\/repo\/a\.nix`/u);
  assert.equal(flagValue(await capturedArgs(f.root, "agy"), "--print-timeout"), "5s");
});

await test("sign-in text from Codex or an active Gemini stream does not abort the session", async (t) => {
  const f = await fixture(t);
  const alarm = JSON.stringify(authPrompt);
  await f.backend("codex", `${record}console.log(${alarm});
    setTimeout(() => fs.writeFileSync(args[args.indexOf('-o') + 1], 'codex finding'), 1000);
  `);
  await f.backend("agy", `${record}${gemini}
    event({ event: 'init' }); console.error(${alarm});
    setTimeout(() => success('gemini finding'), 1000);
  `);
  const result = await f.run(["--members", "codex,gemini"]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /codex finding/u);
  assert.match(result.stdout, /gemini finding/u);
});

await test("a user's Gemini agent remains untouched and the backend never starts", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", agy);
  const agent = join(f.agentDir, agentName);
  await mkdir(f.agentDir, { recursive: true });
  await writeFile(agent, "my own agent\n");
  const result = await f.run(["--members", "gemini"]);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /wasn't written by council; move it aside/u);
  assert.equal(await readFile(agent, "utf8"), "my own agent\n");
  assert.ok(!(await readdir(f.root)).includes("agy-argv"));
});

const outdatedAgent = "---\n# Written by the council command, which rewrites this file; rename it to keep your own agent.\nname: old\n---\n";

for (const [description, contents] of [["outdated", outdatedAgent], ["empty leftover", ""]] as const) {
  await test(`Gemini replaces an ${description} council agent`, async (t) => {
    const f = await fixture(t);
    await f.backend("agy", agy);
    const agent = join(f.agentDir, agentName);
    await mkdir(f.agentDir, { recursive: true });
    await writeFile(agent, contents);
    const result = await f.run(["--members", "gemini"]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(await readFile(agent, "utf8"), /^tools: \[read_file\]$/mu);
  });
}

await test("simultaneous Gemini runs share one complete agent", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", `${gemini}success('gemini finding');`);
  const results = await Promise.all([
    f.run(["--members", "gemini"], { output: "first" }),
    f.run(["--members", "gemini"], { output: "second" }),
  ]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /gemini finding/u);
  }
  assert.deepEqual(await readdir(f.agentDir), [agentName]);
  assert.match(await readFile(join(f.agentDir, agentName), "utf8"), /^tools: \[read_file\]$/mu);
});

await test("Gemini without a login fails quickly and omits the sign-in URL", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", `${record}console.error(${JSON.stringify(`${authPrompt}\n  https://accounts.example/secret`)});${sleep}`);
  const start = performance.now();
  const result = await f.run(["--members", "gemini", "--timeout", "30"]);
  assert.ok(performance.now() - start < 15_000);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /agy is not signed in; run `agy` on the host and sign in/u);
  assert.doesNotMatch(result.stdout, /accounts\.example/u);
});

await test("a missing backend is reported alongside the selected successful backend", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", codex);
  const result = await f.run(["--members", "codex,gemini"]);
  assert.equal(result.code, 3, result.stderr || result.stdout);
  assert.match(result.stdout, /failed: agy not found on PATH/u);
  assert.doesNotMatch(result.stdout, /Claude/u);
});

await test("Gemini receives large prompts by filename", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", codex);
  await f.backend("claude", claude);
  await f.backend("agy", agy);
  await writeFile(join(f.root, "context.txt"), "x".repeat(150_000));
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const inline = (await capturedArgs(f.root, "agy")).at(-1);
  assert.ok(inline !== undefined && inline.length < 1000);
  assert.ok(inline.includes(join(f.root, "out/prompt.md")));
});

for (const characters of [{ codex: "c", claude: "d", gemini: "g" }, { codex: "é", claude: "🦀", gemini: "λx" }]) {
  await test(`stdout is capped by bytes while ${characters.codex} answers remain complete on disk`, async (t) => {
    const f = await fixture(t);
    await f.backend("codex", `${record}fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(characters.codex)}.repeat(50_000));`);
    await f.backend("claude", `${record}console.log(${JSON.stringify(characters.claude)}.repeat(50_000));`);
    await f.backend("agy", `${record}${gemini}success(${JSON.stringify(characters.gemini)}.repeat(50_000));`);
    const result = await f.run();
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.ok(result.stdoutBytes.length <= 9_000);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(result.stdoutBytes);
    assert.equal(Array.from(decoded.matchAll(/\[truncated; full text in/gu)).length, 3);
    const report = await readFile(join(f.root, "out/council.md"), "utf8");
    for (const character of Object.values(characters)) assert.ok(report.includes(character.repeat(50_000)));
  });
}

await test("a backend that does not read stdin can time out without blocking another", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", sleep);
  await f.backend("claude", "console.log('claude finding');");
  await writeFile(join(f.root, "context.txt"), "x".repeat(300_000));
  const start = performance.now();
  const result = await f.run(["--members", "codex,claude", "--timeout", "2"]);
  assert.ok(performance.now() - start < 20_000);
  assert.equal(result.code, 3, result.stderr || result.stdout);
  assert.match(result.stdout, /Codex gpt-6\.2-sol \(medium\): failed: timed out after 2s/u);
  assert.match(result.stdout, /Claude Opus 5\.5 \(medium\): ok/u);
  assert.match(result.stdout, /claude finding/u);
});

await test("a descendant holding stdout is stopped without losing its parent's answer", async (t) => {
  const f = await fixture(t);
  await f.backend("claude", `
    const fs = require('node:fs');
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000);'], { stdio: 'inherit' });
    fs.writeFileSync('grandchild-pid', String(child.pid));
    console.log('claude finding');
    child.unref();
  `);
  const start = performance.now();
  const result = await f.run(["--members", "claude", "--timeout", "30"]);
  assert.ok(performance.now() - start < 20_000);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /claude finding/u);
  const pid = await readFile(join(f.root, "grandchild-pid"), "utf8");
  assert.match(pid, /^\d+$/u);
  try {
    const processStat = await readFile(`/proc/${pid}/stat`, "utf8");
    assert.match(processStat, /\) Z /u);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
});

await test("each run gets a fresh directory and explicit output rejects stale results", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", codex);
  const first = await f.run(["--members", "codex"], { output: null });
  assert.equal(first.code, 0, first.stderr || first.stdout);
  await f.backend("codex", "");
  const second = await f.run(["--members", "codex"], { output: null });
  assert.equal(second.code, 4, second.stderr || second.stdout);
  assert.match(second.stdout, /failed: empty answer/u);
  assert.equal((await readdir(join(f.root, ".tmp/council"))).length, 2);

  await mkdir(join(f.root, "out"));
  await writeFile(join(f.root, "out/codex.md"), "stale finding");
  const reused = await f.run(["--members", "codex"]);
  assert.equal(reused.code, 2);
  assert.match(reused.stderr, /already exists/u);
  assert.equal(await readFile(join(f.root, "out/codex.md"), "utf8"), "stale finding");
});

await test("oversized context is rejected before starting backends", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "context.txt"), "x".repeat(500_000));
  const result = await f.run();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /pass less context/u);
  assert.ok(!(await readdir(f.root)).includes("out"));
});
