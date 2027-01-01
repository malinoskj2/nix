import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = process.env.SANDBOX_VIDEO;

async function fixture(t, format = "yuv420p", codec = "libx264", offset = "0") {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-video-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const bin = join(dir, "bin");
  await mkdir(bin);
  const file = join(dir, codec === "ffv1" ? "input file.mkv" : "input file.mp4");
  const out = join(dir, "new.mp4");
  await run("ffmpeg", [
    "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=8:duration=1",
    "-f", "lavfi", "-i", "sine=duration=1", "-vf", "select=not(eq(n\\,3))", "-fps_mode:v", "vfr",
    "-c:v", codec, "-pix_fmt", format, "-c:a", "aac", "-output_ts_offset", offset, file,
  ]);
  await writeFile(join(bin, "ffmpeg"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls", JSON.stringify(args) + "\\n");
if (args.includes("h264_nvenc") || args.includes("-hwaccel")) {
  fs.writeFileSync(args.at(-1), "partial");
  if (process.env.FAIL === "cancel") process.kill(process.pid, "SIGTERM");
  if (process.env.FAIL === "interrupt") {
    process.kill(process.ppid, "SIGINT");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  if (process.env.FAIL.startsWith("race:")) fs.writeFileSync("new.mp4", "another export");
  if (process.env.FAIL) {
    console.error(process.env.FAIL);
    process.exit(1);
  }
  process.exit(2);
}
const r = require("node:child_process").spawnSync("ffmpeg", args,
  { env: { ...process.env, PATH: process.env.ORIGINAL_PATH }, stdio: "inherit" });
process.exitCode = r.status ?? 1;
`, { mode: 0o700 });
  const invoke = (failure, ...args) => run(cli, [...args, file, out], {
    cwd: dir, timeout: 10000,
    env: { ...process.env, ORIGINAL_PATH: process.env.PATH, PATH: bin + ":" + process.env.PATH, FAIL: failure },
  });
  const calls = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
  return { dir, file, out, invoke, calls };
}

async function timing(file) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-show_entries", "stream=codec_name,time_base,width,height,pix_fmt:frame=pts,stream_index", "-of", "json", file,
  ]);
  const { streams, frames } = JSON.parse(stdout);
  return { streams, timestamps: streams.map((_, i) => frames.filter(frame => frame.stream_index === i).map(frame => frame.pts)) };
}

test("resident NVDEC → NVENC falls back once on CUDA failure without publishing a partial", async t => {
  const f = await fixture(t);
  const { stderr } = await f.invoke("cuCtxCreate failed -> CUDA_ERROR_OUT_OF_MEMORY: out of memory");
  assert.match(stderr, /retrying once/);
  const calls = await f.calls();
  assert.equal(calls.length, 2);
  const [gpu, software] = calls;
  assert.deepEqual(gpu.slice(gpu.indexOf("-hwaccel"), gpu.indexOf("-i")), ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]);
  assert.ok(gpu.includes("h264_nvenc"));
  assert.ok(!gpu.includes("-vf") && !gpu.includes("-pix_fmt"));
  assert.ok(software.includes("libx264") && !software.includes("cuda"));
  assert.notEqual(gpu.at(-1), software.at(-1));
  assert.deepEqual(await timing(f.out), await timing(f.file));
  assert.ok(!(await readdir(f.dir)).some(name => name.startsWith(".sandbox-video-")));
});

test("explicit software never starts a hardware codec or replaces an existing output", async t => {
  const f = await fixture(t, "yuv420p", "libx264", "2");
  await f.invoke("", "--software");
  const calls = await f.calls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("libx264"));
  const before = await timing(f.out);
  assert.ok(before.timestamps[0][0] > 0);
  assert.deepEqual(before, await timing(f.file));
  await assert.rejects(f.invoke(""), /already exists; choose a new output/);
  assert.equal((await f.calls()).length, 1);
  assert.deepEqual(await timing(f.out), before);
});

test("input and write failures do not trigger an encoder retry", async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke("Error writing trailer: No space left on device"), /No space/);
  assert.equal((await f.calls()).length, 1);
  assert.ok(!(await readdir(f.dir)).includes("new.mp4"));
  await assert.rejects(f.invoke("", "--crf", "12"), /unexpected argument/);
  assert.equal((await f.calls()).length, 1);
});

test("refuses to silently quantize a high bit depth source", async t => {
  const f = await fixture(t, "yuv420p10le");
  await assert.rejects(f.invoke(""), /unsupported media/);
  assert.ok(!(await readdir(f.dir)).includes("calls"));
});

test("a codec outside NVDEC coverage goes straight to software", async t => {
  const f = await fixture(t, "yuv420p", "ffv1");
  await f.invoke("");
  const calls = await f.calls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("libx264"));
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=color_range:frame=pts_time", "-of", "json", f.out]);
  const { streams, frames } = JSON.parse(stdout);
  assert.equal(streams[0].color_range, "tv");
  assert.deepEqual(frames.map(frame => Number(frame.pts_time)), [0, 0.125, 0.25, 0.5, 0.625, 0.75, 0.875]);
});

test("a terminated encoder is never replayed", async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke("cancel"));
  assert.equal((await f.calls()).length, 1);
  assert.ok(!(await readdir(f.dir)).includes("new.mp4"));
});

test("Ctrl+C stops the encoder and leaves nothing behind", async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke("interrupt"), error => error.code === 1 && /sandbox-video: cancelled/.test(error.stderr));
  assert.equal((await f.calls()).length, 1);
  assert.ok(!(await readdir(f.dir)).some(name => name === "new.mp4" || name.startsWith(".sandbox-video-")));
});

test("a concurrent writer retains its output when the driver is missing", async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke("race: Cannot load libnvidia-encode.so.1"), /was created while encoding/);
  assert.equal((await f.calls()).length, 2);
  assert.equal(await readFile(f.out, "utf8"), "another export");
});
