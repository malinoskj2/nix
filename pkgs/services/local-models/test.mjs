import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const GIB = 2 ** 30;

/** Runs the command against an engine that always picks `weights`, and collects what it says. */
async function load(t, { env = {}, command, onStderr = () => {} }) {
  const work = mkdtempSync(join(tmpdir(), "local-models-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const weights = join(work, "weights.bin");
  const lease = join(work, "lease");
  const engine = join(work, "engine");
  writeFileSync(weights, "");
  truncateSync(weights, GIB);
  writeFileSync(lease, "");
  const chosen = JSON.stringify({ models: [{ alias: "big", path: weights, tier: "scratch" }], leases: [lease] });
  writeFileSync(engine, `#!${process.env.BASH_PATH}\nprintf '%s\\n' '${chosen}'\ncat >/dev/null\n`);
  chmodSync(engine, 0o755);
  const temporary = mkdtempSync(join(work, "tmp-"));
  const child = spawn(process.env.LOCAL_MODELS, ["run", "big", "--root", work, "--", process.env.BASH_PATH, "-c", command], {
    env: { PATH: process.env.PATH, TMPDIR: temporary, LOCAL_MODELS_ENGINE: engine, LEASE: lease, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (text) => (out += text));
  child.stderr.on("data", (text) => onStderr((err += text), child));
  const [code] = await once(child, "close");
  return { code, out, err, left: readdirSync(temporary) };
}

test("reports a large model as the command and its children read it", { timeout: 60_000 }, async (t) => {
  const command = `
    dd bs=1M count=512 of=/dev/null <"$MODEL_LOAD_ROOT/big" 2>/dev/null
    sleep 2.5
    dd bs=1M of=/dev/null <"$MODEL_LOAD_ROOT/big" 2>/dev/null
    sleep 2`;
  const ran = await load(t, { env: { LOCAL_MODELS_LOAD_PROGRESS_SECONDS: "1" }, command });
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.err, /loading big from the scratch SSD: 1\.0 GiB in 1 files; progress every 1s/u);
  assert.match(ran.err, /in page cache or read: 5\d\d\.\d MiB of 1\.0 GiB \(5\d%\), .*\(estimate\)/u);
  assert.match(ran.err, /all 1\.0 GiB of big from the scratch SSD reached memory/u);
  assert.deepEqual(ran.left, []);
});

test("the command holds the lease itself, and progress can be turned off", async (t) => {
  const command = 'kill -9 $PPID; flock -n -x "$LEASE" true; echo "busy=$?"';
  const ran = await load(t, { env: { LOCAL_MODELS_LOAD_PROGRESS_SECONDS: "0" }, command });
  assert.equal(ran.out, "busy=1\n");
  assert.equal(ran.err, "");
});

test("passes signals on and exits as the command did", async (t) => {
  const command = "trap 'exit 7' TERM; echo ready >&2; while :; do sleep 0.05; done";
  const env = { LOCAL_MODELS_LOAD_PROGRESS_SECONDS: "0" };
  const stop = (err, child) => err.includes("ready") && child.kill("SIGTERM");
  assert.equal((await load(t, { env, command, onStderr: stop })).code, 7);
  assert.equal((await load(t, { env, command: "kill -TERM $$" })).code, 143);
});
