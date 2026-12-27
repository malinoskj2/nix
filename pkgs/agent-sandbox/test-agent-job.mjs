import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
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
