import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agentName, contextText, fixture, promptText } from "./fixture.ts";
import { waitForFile } from "./install-barrier.ts";

const claude = "console.log('claude fixture');\n";
const success = "(response) => console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }))";

await test("duplicate members share one backend under a low file-descriptor limit", async (t) => {
  const f = await fixture(t);
  await f.backend("codex", `
    const fs = require('node:fs');
    fs.appendFileSync('codex-calls', 'call\\n');
    fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'codex fixture');
  `);
  await f.backend("claude", `require('node:fs').appendFileSync('claude-calls', 'call\\n'); ${claude}`);
  const members = `${"codex,".repeat(128)}claude`;
  const result = await f.run(["--members", members], { limitFiles: 64 });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(await readFile(join(f.root, "codex-calls"), "utf8"), "call\n");
  assert.equal(await readFile(join(f.root, "claude-calls"), "utf8"), "call\n");
  const report = await readFile(join(f.root, "out/council.md"), "utf8");
  assert.equal(Array.from(report.matchAll(/^## Codex gpt-6\.2-sol \(medium\) \(ok\)$/gmu)).length, 128);
  assert.match(report, /^## Claude Opus 5\.5 \(medium\) \(ok\)\n\nclaude fixture$/mu);
});

await test("backend search reports ENOEXEC and never interprets a file with no shebang", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.bin, "claude"), "printf ran > shell-ran\n", { mode: 0o700 });
  const failed = await f.run(["--members", "claude"]);
  assert.equal(failed.code, 4);
  assert.match(failed.stdout, /failed: OSError: \[Errno 8\] Exec format error: 'claude'/u);
  assert.equal(await readFile(join(f.root, "out/claude.md"), "utf8"), "");

  const next = join(f.root, "next");
  await mkdir(next);
  await f.backend("claude", claude, next);
  const recovered = await f.run(["--members", "claude", "--out-dir", "other"], { env: { PATH: `${f.bin}:${next}` } });
  assert.equal(recovered.code, 0, recovered.stderr || recovered.stdout);
  assert.match(recovered.stdout, /claude fixture/u);
  assert.ok(!(await readdir(f.root)).includes("shell-ran"));
});

await test("Gemini validates the last successful response after the stream ends", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", `const success = ${success}; success(123); success('final response');`);
  const valid = await f.run(["--members", "gemini"]);
  assert.equal(valid.code, 0, valid.stderr || valid.stdout);
  assert.equal(await readFile(join(f.root, "out/gemini.md"), "utf8"), "final response");

  await f.backend("agy", `const success = ${success}; success('superseded response'); success(123);`);
  const invalid = await f.run(["--members", "gemini", "--out-dir", "invalid"]);
  assert.equal(invalid.code, 4);
  assert.match(invalid.stdout, /failed: TypeError: data must be str, not int/u);
  assert.ok(!(await readdir(join(f.root, "invalid"))).includes("gemini.md"));
});

await test("large timeouts preserve the integer and float boundaries", async (t) => {
  const f = await fixture(t);
  await f.backend("claude", claude);
  const finite = await f.run(["--members", "claude", "--timeout", `1${"0".repeat(307)}`]);
  assert.equal(finite.code, 0, finite.stderr || finite.stdout);
  assert.equal(finite.stderr, "");
  const overflow = await f.run(["--members", "claude", "--out-dir", "overflow", "--timeout", `1${"0".repeat(309)}`]);
  assert.equal(overflow.code, 4);
  assert.match(overflow.stdout, /failed: OverflowError: int too large to convert to float/u);
  const invalid = await f.run(["--members", "claude", "--timeout", "1".repeat(4301)]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /argument --timeout: invalid int value/u);
});

await test("timeout accepts Unicode decimal digits and rejects ASCII information separators", async (t) => {
  const f = await fixture(t);
  await f.backend("claude", claude);
  const valid = await f.run(["--members", "claude", "--timeout", "\u0085١_٥\u0085"]);
  assert.equal(valid.code, 0, valid.stderr || valid.stdout);
  const invalid = await f.run(["--members", "claude", "--timeout", `${String.fromCharCode(28)}5`]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /argument --timeout: invalid int value: '\\x1c5'/u);
});

await test("ambiguous options retain their candidate lists and error order", async (t) => {
  const f = await fixture(t);
  const short = await f.run(["-=value"]);
  assert.equal(short.code, 2);
  assert.match(short.stderr, /ambiguous option: -=value could match -h, --help, --prompt-file, --context-file, --out-dir, --timeout, --members/u);
  const long = await f.run(["--=value"]);
  assert.equal(long.code, 2);
  assert.match(long.stderr, /ambiguous option: --=value could match --help, --prompt-file, --context-file, --out-dir, --timeout, --members/u);
  const missing = await f.run(["--prompt-file", "--=value"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /argument --prompt-file: expected one argument/u);
  assert.equal((await f.run(["--help", "--=value"])).code, 0);
});

await test("help and usage wrap to the terminal width", async (t) => {
  const f = await fixture(t);
  const narrow = { env: { COLUMNS: "40" } };
  const help = await f.run(["--help"], narrow);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^usage: council\.py \[-h\]\n {18}--prompt-file PROMPT_FILE\n/u);
  assert.match(help.stdout, /^ {2}-h, --help {6}show this help\n {18}message and exit$/mu);
  const error = await f.run(["--prompt-file"], narrow);
  assert.equal(error.code, 2);
  const usage = help.stdout.split("\n\n", 1).at(0);
  assert.ok(usage !== undefined && error.stderr.startsWith(usage));
  const wide = await f.run(["--help"], { env: { COLUMNS: "160" } });
  assert.match(wide.stdout, /^usage: council\.py .*\[--members MEMBERS\]$/mu);
});

await test("prompt and context files accept trailing slashes", async (t) => {
  const f = await fixture(t);
  await f.backend("claude", claude);
  const result = await f.run(["--members", "claude", "--prompt-file", "prompt.txt///"], { context: "./context.txt//" });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const prompt = await readFile(join(f.root, "out/prompt.md"), "utf8");
  assert.ok(prompt.includes(`## Request\n\n${promptText}\n\n## Context: ${f.root}/context.txt\n\n${contextText}`));
});

await test("Gemini rejects lone surrogates in a final answer without replacing them", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", String.raw`const success = ${success}; success('🦀x\ud800y');`);
  const result = await f.run(["--members", "gemini"]);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /UnicodeEncodeError: 'utf-8' codec can't encode character '\\ud800' in position 2: surrogates not allowed/u);
  assert.equal(await readFile(join(f.root, "out/gemini.md"), "utf8"), "");
  assert.match(await readFile(join(f.root, "out/gemini.jsonl"), "utf8"), /\\ud800/u);
});

await test("Gemini rejects lone surrogates in a saved partial answer", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", String.raw`console.log(JSON.stringify({ step_update: { step_type: 'agent_response', text_delta: '\udc00' } }));`);
  const result = await f.run(["--members", "gemini"]);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /UnicodeEncodeError: .*'\\udc00'.*surrogates not allowed/u);
  assert.equal(await readFile(join(f.root, "out/gemini.md"), "utf8"), "");
});

await test("lone surrogates in separate Gemini deltas do not form a pair", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", String.raw`
    const show = (text_delta) => console.log(JSON.stringify({ step_update: { step_type: 'agent_response', text_delta } }));
    show('  \ud83e');
    show('\udd80  ');
  `);
  const result = await f.run(["--members", "gemini"]);
  assert.equal(result.code, 4, result.stderr || result.stdout);
  assert.match(result.stdout, /UnicodeEncodeError: .*characters in position \d+-\d+: surrogates not allowed/u);
  assert.equal(await readFile(join(f.root, "out/gemini.md"), "utf8"), "");
});

await test("Gemini accepts valid surrogate pairs after a superseded lone surrogate", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", String.raw`const success = ${success}; success('\ud800'); success('\ud83e\udd80');`);
  const result = await f.run(["--members", "gemini"]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(await readFile(join(f.root, "out/gemini.md"), "utf8"), "🦀");
});

await test("a lone surrogate in a Gemini error cannot be written to the combined report", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", String.raw`console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: '\ud800' } }));`);
  const result = await f.run(["--members", "gemini"]);
  assert.equal(result.code, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /UnicodeEncodeError: .*surrogates not allowed/u);
  assert.equal(result.stdout, "");
  assert.equal(await readFile(join(f.root, "out/council.md"), "utf8"), "");
});

await test("both Gemini backends read the complete agent when the first install pauses before writing", async (t) => {
  const f = await fixture(t);
  await f.backend("agy", `
    const fs = require('node:fs');
    const path = require('node:path');
    const name = process.argv[process.argv.indexOf('--agent') + 1];
    const response = fs.readFileSync(path.join(process.env.HOME, '.gemini/config/agents', name + '.md'), 'utf8');
    if (!response.includes('tools: [read_file]\\n')) process.exit(7);
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }));
  `);
  const preload = new URL("./pause-install.ts", import.meta.url);
  const first = f.run(["--members", "gemini", "--out-dir", "first"], {
    env: { NODE_OPTIONS: `--import=${preload.href}`, COUNCIL_INSTALL_BARRIER: f.root },
  });
  let installed: string;
  try {
    await waitForFile(join(f.root, "paused"));
    const staged = await readFile(join(f.root, "paused"), "utf8");
    assert.equal((await stat(staged)).size, 0);
    assert.equal((await readdir(f.agentDir)).length, 1);
    const second = await f.run(["--members", "gemini", "--out-dir", "second"]);
    assert.equal(second.code, 0, second.stderr || second.stdout);
    installed = await readFile(join(f.agentDir, agentName), "utf8");
    assert.match(installed, /^tools: \[read_file\]$/mu);
    assert.equal(await readFile(join(f.root, "second/gemini.md"), "utf8"), installed);
  } finally {
    await writeFile(join(f.root, "release"), "");
    const resumed = await first;
    assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
  }
  assert.equal(await readFile(join(f.root, "first/gemini.md"), "utf8"), installed);
  assert.deepEqual(await readdir(f.agentDir), [agentName]);
});
