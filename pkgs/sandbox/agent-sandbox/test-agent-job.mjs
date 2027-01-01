import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
    const result = await promisify(execFile)(process.execPath, [tool, ...args], { cwd: dir, env, timeout: 8000 });
    return result.stdout.trim();
  }
  const start = (script) => run("start", log, "--", process.execPath, "-e", script);
  return { dir, env, log, run, start };
}

function mediaFixture(t, options = {}) {
  const { dir, log, run } = setup(t);
  const file = name => join(dir, name);
  const spec = {
    version: 1, sources: ["source"], tools: ["tool"], toolVersion: "v1", quality: "full", seed: 12,
    modelRevision: "a".repeat(40), parameters: { note: "private text" }, fresh: false, output: "out.ppm",
    ...options,
  };
  const request = data => writeFileSync(file("recipe"), JSON.stringify(data));
  request(spec);
  writeFileSync(file("source"), "123");
  writeFileSync(file("tool"), "v1");
  const generate = (code = "") => writeFileSync(file("render"), `#!${process.execPath}
const fs = require("node:fs");
const recipe = JSON.parse(fs.readFileSync(process.env.AGENT_MEDIA_REQUEST));
process.stdout.write("P6\\n1 1\\n255\\n" + fs.readFileSync(recipe.sources[0]));
${code}
`, { mode: 0o700 });
  generate();
  const launch = (target = log) => run("media", target, "recipe", "render");
  const retrieve = (id, ...extra) => run("retrieve", id, "recipe", "render", ...extra);
  return { file, spec, request, generate, launch, retrieve, run };
}

test("media receipt returns the original only for an unchanged job and never overwrites it", async t => {
  const { file, launch, retrieve, run } = mediaFixture(t);
  const id = await launch();
  const status = await run("wait", id);
  assert.equal(JSON.parse(status).reusable, true);
  assert.doesNotMatch(status + readFileSync(file("agent-job-" + id + "/media")), /private text|render|out\.ppm/);
  assert.equal(await retrieve(id), file("out.ppm"));
  await assert.rejects(retrieve(id, "--fresh"), { code: 1 });
  const collision = await launch(file("second-log"));
  await assert.rejects(run("wait", collision), { code: 125 });
  assert.equal(JSON.parse(await run("status", collision)).error, "EEXIST");
  assert.equal(await retrieve(id), file("out.ppm"));
  unlinkSync(file("out.ppm"));
  await assert.rejects(retrieve(id), { code: 1 });
});

test("media receipt invalidates on any input, generator, recipe or output change", async t => {
  for (const [key, value] of Object.entries({
    seed: 19, quality: "preview", toolVersion: "v2", modelRevision: "b".repeat(40), parameters: { width: 12 },
    source: "456", tool: "v2", "out.ppm": "bad", render: "new",
  })) {
    const { file, spec, request, launch, retrieve, run } = mediaFixture(t);
    const id = await launch();
    assert.equal(JSON.parse(await run("wait", id)).reusable, true);
    if (Object.hasOwn(spec, key)) request({ ...spec, [key]: value });
    else writeFileSync(file(key), value);
    await assert.rejects(retrieve(id), { code: 1 });
  }
});

test("media cannot reuse negative seed sentinels or unspecified tool versions", async t => {
  for (const options of [{ seed: -1 }, { seed: "-1" }, { toolVersion: "" }, { quality: "  " }]) {
    const { file, launch, run } = mediaFixture(t, options);
    const id = await launch();
    await assert.rejects(run("wait", id), { code: 125 });
    assert.throws(() => readFileSync(file("out.ppm")), { code: "ENOENT" });
  }
});

test("media receipt excludes partial outputs, unstable sources, unpinned recipes and fresh variations", async t => {
  for (const [script, options, code] of [
    ["process.exit(9)", {}, 9],
    ['fs.writeFileSync("source", "987")', {}, 0],
    ["", { modelRevision: "latest" }, 125],
    ["", { fresh: true }, 0],
    ["", { output: "../outside" }, 125],
    ["", { sources: ["link"] }, 125],
  ]) {
    const { file, generate, launch, retrieve, run } = mediaFixture(t, options);
    symlinkSync("source", file("link"));
    generate(script);
    const id = await launch();
    if (code) await assert.rejects(run("wait", id), { code });
    else assert.equal(JSON.parse(await run("wait", id)).reusable, false);
    await assert.rejects(retrieve(id), { code: 1 });
  }
});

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
