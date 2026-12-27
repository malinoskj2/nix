import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const tool = join(import.meta.dirname, "agent-job.mjs");

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, XDG_RUNTIME_DIR: dir };
  const log = join(dir, "log");
  async function run(...args) {
    const result = await promisify(execFile)(process.execPath, [tool, ...args], { env, timeout: 8000 });
    return result.stdout.trim();
  }
  const start = (script) => run("start", log, "--", process.execPath, "-e", script);
  return { dir, env, log, run, start };
}

test("concurrent waiters and a late reader get one identical terminal event after a disconnect", async (t) => {
  const { run, start, log, env } = setup(t);
  const id = await start(`
    const mark = (...args) => require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(tool)}, ...args]);
    console.log("private content");
    mark("phase", "wait");
    mark("ready");
    setTimeout(() => mark("phase", "retrieve"), 400);
  `);
  const gone = spawn(process.execPath, [tool, "wait", id], { env });
  const ready = JSON.parse(await run("wait-ready", id));
  assert.ok(ready.ready >= ready.started);
  gone.kill();
  const readers = Array.from({ length: 8 }, () => run("wait", id));
  const events = (await Promise.all(readers)).map(value => JSON.parse(value));
  const last = JSON.parse(await run("wait", id));
  assert.equal(last.state, "succeeded");
  assert.equal(last.id, id);
  assert.ok(last.phasesMs.wait > 0);
  assert.equal(last.code, 0);
  for (const event of events) {
    assert.equal(event.finished, last.finished);
    assert.equal(event.state, last.state);
    assert.ok(event.observed >= event.finished);
  }
  assert.ok(!JSON.stringify(last).includes("private content"));
  assert.equal(readFileSync(log, "utf8").trim(), "private content");
  await assert.rejects(start("process.exit(9)"), /EEXIST/);
  assert.equal(JSON.parse(await run("status", id)).finished, last.finished);
});

test("failure before readiness, startup failure and handle reuse", async (t) => {
  const { start, run, log } = setup(t);
  const id = await start("process.exit(19)");
  await assert.rejects(run("wait-ready", id), { code: 19 });
  await assert.rejects(run("wait", id), { code: 19 });
  unlinkSync(log);
  const other = await run("start", log, "--", "/does/not/exist");
  assert.notEqual(id, other);
  await assert.rejects(run("wait", other), { code: 125 });
  assert.equal(JSON.parse(await run("status", other)).error, "ENOENT");
  assert.equal(JSON.parse(await run("status", id)).code, 19);
  await assert.rejects(run("wait", "../bad"), /invalid job ID/);
});

test("cancellation waits for confirmed exit and cannot signal a reused process", async (t) => {
  const { start, run } = setup(t);
  const id = await start("setTimeout(()=>{}, 5000)");
  await assert.rejects(run("cancel", id), { code: 125 });
  const stopped = JSON.parse(await run("status", id));
  assert.equal(stopped.state, "cancelled");
  assert.equal(stopped.signal, "SIGTERM");
  assert.ok(stopped.finished >= stopped.cancelRequested);
  await assert.rejects(run("cancel", id), { code: 125 });
  assert.equal(JSON.parse(await run("status", id)).finished, stopped.finished);
});

test("lost socket falls back to the durable event without resubmitting", async (t) => {
  const { start, run, dir } = setup(t);
  const id = await start("setTimeout(()=>{}, 350)");
  const path = join(dir, "agent-job-" + id);
  unlinkSync(join(path, "events"));
  assert.equal(JSON.parse(await run("wait", id)).state, "succeeded");
});

test("offline timings join opaque IDs across archives, count gaps and union overlaps without content", async (t) => {
  const { dir } = setup(t);
  const path = join(dir, "private");
  const id = "private";
  const at = Date.parse("2026-12-20");
  const row = (type, time, data) => ({ type, sessionId: id, timestamp: at + time, ...data });
  const input = [
    row("session_meta", 0, { payload: { id, cwd: "/projects-archive/private", prompt: id } }),
    row("response_item", 0, { payload: { call_id: id, type: "function_call", name: "write_stdin", arguments: id } }),
    row("response_item", 50, { payload: { call_id: id, type: "function_call_output", output: id } }),
    row("event_msg", 45, { payload: { type: "item_completed", started_at_ms: at + 15, completed_at_ms: at + 45,
      item: { type: "CommandExecution", id, call_id: id, process_id: id, status: "failed", duration: { secs: 0, nanos: 30_000_000 } } } }),
    row("assistant", 25, { cwd: "/orca/workspaces/private/lane", message: { content: [{ type: "tool_use", id, input: id }] } }),
    row("user", 75, { message: { content: [{ type: "tool_result", tool_use_id: id, content: id }] } }),
    row("call-started", 80, { toolUseId: "gap" }),
    row("call-started", -1, { toolUseId: "out-of-range" }),
    { result: { dispatch: { id, createdAt: at }, worker: { effects: [{ kind: "worktree", createdAt: at + 10 }] } } },
    { id, state: "cancelled", requested: at, finished: at + 10, phasesMs: { wait: 5, command: id },
      reader: id, action: "status", waitRequested: at + 10, observed: at + 15 },
  ];
  writeFileSync(path, input.map(value => JSON.stringify(value)).join("\n") + "\n{invalid");
  const collect = async (...args) => (await promisify(execFile)(process.execPath,
    [join(import.meta.dirname, "agent-timings.mjs"), ...args, "--week", "2026-12-20", path, path])).stdout;
  const summary = JSON.parse(await collect());
  assert.equal(summary.occupiedMs, 75);
  assert.equal(summary.claude.count, 2);
  assert.equal(summary.claude.linked, 1);
  assert.equal(summary.execution.error, 0);
  assert.equal(summary.execution.matched, 1);
  assert.equal(summary.orca.missing.terminal, 1);
  assert.equal(summary.orca.missing.checkout, 0);
  assert.equal(summary.gaps.malformed, 2);
  const events = await collect("--events");
  assert.doesNotMatch(events, /private|prompt|arguments|output|command|content/);
  const rows = events.trim().split("\n").map(line => JSON.parse(line));
  const find = kind => rows.find(row => row.kind === kind);
  assert.equal(find("codex").project, find("claude").project);
  assert.equal(find("codex").id, find("execution").parent);
  assert.match(find("execution").process, /^[a-f0-9]{24}$/);
  assert.equal(find("codex").poll, true);
  assert.equal(find("job").cancelled, true);
  assert.equal(find("job").wait, 5);
  assert.equal(find("reader").parent, find("job").id);
  assert.equal(summary.reader.polls, 1);
});
