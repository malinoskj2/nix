import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const wrapper = process.argv[2] ?? process.env.SOULSEEK_WRAPPER;
assert.ok(wrapper, "usage: node soulseek-rs.test.mts <wrapper.mts>");

// A stand-in for soulseek-rs-unwrapped: it records its argv and env, and as `daemon` it serves
// newline-delimited JSON-RPC on the state dir's socket from a state file the test rewrites.
const mock = `
import { createServer } from "node:net";
import { readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.SOULSEEK_STATE_DIR;
const record = (line) => appendFileSync(join(dir, "events"), line + "\\n");
writeFileSync(join(dir, "invocation.json"), JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
if (process.argv[2] !== "daemon" || ["status", "stop", "token"].includes(process.argv[3])) {
  process.stdout.write("passthrough " + process.argv.slice(2).join(" ") + "\\n");
  process.exit(0);
}
writeFileSync(join(dir, "pid"), String(process.pid));
const state = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
process.on("SIGTERM", () => {
  record("sigterm");
  if (!state().ignoreTerm) process.exit(0);
});
const socket = join(dir, "daemon.sock");
rmSync(socket, { force: true });
let clients = 0;
const server = createServer((conn) => {
  let authed = false, buffer = "";
  conn.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\\n")) >= 0) {
      const req = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      const reply = (result) => conn.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
      if (!authed) {
        if (req.method !== "auth") { conn.destroy(); return; }
        authed = true; clients++;
        conn.on("close", () => clients--);
        conn.write(JSON.stringify({ jsonrpc: "2.0", method: "event.room", params: { event: "noise" } }) + "\\n");
        if (req.params?.protocol !== 2) { conn.destroy(); return; }
        reply({ protocol: 2, daemon_version: "22.0.0", username: "mock" });
        continue;
      }
      const s = state();
      record(req.method);
      if (req.method === "daemon.status") reply({ clients: clients + (s.extraClients ?? 0), username: "mock" });
      else if (req.method === "download.list") reply({ downloads: s.downloads ?? [] });
      else if (req.method === "daemon.stop") {
        reply({ ok: true });
        if (!s.ignoreStop) setTimeout(() => process.exit(0), 50);
      } else conn.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown" } }) + "\\n");
    }
  });
});
server.listen(socket);
`;

type Fixture = { dir: string; state: string; secrets: string; env: NodeJS.ProcessEnv };

function fixture(extra: NodeJS.ProcessEnv = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "slsk-"));
  const state = join(dir, "state");
  const secrets = join(dir, "secrets");
  mkdirSync(state);
  mkdirSync(secrets);
  writeFileSync(join(dir, "mock.mjs"), mock);
  const bin = join(dir, "soulseek-rs-unwrapped");
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "mock.mjs"))} "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(join(state, "state.json"), "{}");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(dir, "home"),
    SOULSEEK_STATE_DIR: state,
    SOULSEEK_RS_UNWRAPPED: bin,
    SOULSEEK_AGENT_SECRETS_DIR: secrets,
    SOULSEEK_IDLE_POLL_SECS: "0.1",
    SOULSEEK_IDLE_TIMEOUT_SECS: "1",
    SOULSEEK_STOP_GRACE_SECS: "0.5",
    ...extra,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return { dir, state, secrets, env };
}

function setState(f: Fixture, value: object) {
  writeFileSync(join(f.state, "state.json.tmp"), JSON.stringify(value));
  spawnSync("mv", [join(f.state, "state.json.tmp"), join(f.state, "state.json")]);
}

function events(f: Fixture): string[] {
  const file = join(f.state, "events");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

function run(f: Fixture, args: string[], input = "") {
  return spawnSync(process.execPath, [wrapper!, ...args], { env: f.env, input, encoding: "utf8" });
}

function start(f: Fixture, args: string[] = ["daemon"]) {
  const child = spawn(process.execPath, [wrapper!, ...args], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (d) => (stderr += d));
  const exit = new Promise<{ code: number | null; elapsed: number }>((resolve) => {
    const began = Date.now();
    child.on("exit", (code) => resolve({ code, elapsed: Date.now() - began }));
  });
  return { child, exit, stderr: () => stderr };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function daemonPid(f: Fixture): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const file = join(f.state, "pid");
    const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    if (pid > 0) return pid;
    await sleep(50);
  }
  throw new Error("the mock daemon never started");
}

function running(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

test("queued and in-progress downloads keep the daemon past the idle timeout", async () => {
  const f = fixture();
  setState(f, { downloads: [{ filename: "a", status: { state: "queued" } }, { filename: "b", status: { state: "completed" } }] });
  const d = start(f);
  await daemonPid(f);
  await sleep(1800);
  assert.ok(running(d.child), "stopped while a download was queued");
  setState(f, { downloads: [{ filename: "a", status: { state: "in_progress", bytes_downloaded: 1, total_bytes: 2 } }] });
  await sleep(1500);
  assert.ok(running(d.child), "stopped while a download was in progress");
  setState(f, {
    downloads: [
      { filename: "a", status: { state: "completed" } },
      { filename: "b", status: { state: "failed", reason: null } },
      { filename: "c", status: { state: "cancelled" } },
      { filename: "d", status: { state: "timed_out" } },
    ],
  });
  const { code, elapsed } = await d.exit;
  assert.equal(code, 0);
  assert.ok(elapsed >= 3300, `stopped after ${elapsed}ms`);
  assert.ok(events(f).includes("daemon.stop"), "never sent daemon.stop");
  assert.ok(!events(f).includes("sigterm"), "escalated though daemon.stop worked");
});

test("attached clients keep the daemon past the idle timeout", async () => {
  const f = fixture();
  setState(f, { extraClients: 1 });
  const d = start(f);
  await daemonPid(f);
  await sleep(2000);
  assert.ok(running(d.child), "stopped while another client was attached");
  const settled = Date.now();
  setState(f, {});
  const { code } = await d.exit;
  assert.equal(code, 0);
  assert.ok(Date.now() - settled >= 900, "stopped before the idle timeout ran out");
  assert.ok(events(f).includes("daemon.stop"));
});

test("an idle daemon is stopped over RPC once the timeout runs out", async () => {
  const f = fixture();
  const d = start(f);
  const pid = await daemonPid(f);
  const { code, elapsed } = await d.exit;
  assert.equal(code, 0);
  assert.ok(elapsed >= 1000 && elapsed < 4000, `stopped after ${elapsed}ms`);
  assert.deepEqual(events(f).filter((e) => e === "daemon.stop"), ["daemon.stop"]);
  assert.ok(!alive(pid), "the daemon outlived the watchdog");
});

test("a daemon that ignores daemon.stop and SIGTERM is killed", async () => {
  const f = fixture();
  setState(f, { ignoreStop: true, ignoreTerm: true });
  const d = start(f);
  const pid = await daemonPid(f);
  const { code } = await d.exit;
  assert.equal(code, 0);
  assert.ok(events(f).includes("daemon.stop"));
  assert.ok(events(f).includes("sigterm"));
  assert.match(d.stderr(), /SIGKILL/);
  await sleep(100);
  assert.ok(!alive(pid), "the daemon survived SIGKILL");
});

test("a daemon that ignores only daemon.stop gets SIGTERM", async () => {
  const f = fixture();
  setState(f, { ignoreStop: true });
  const d = start(f);
  const pid = await daemonPid(f);
  const { code } = await d.exit;
  assert.equal(code, 0);
  assert.ok(events(f).includes("sigterm"));
  assert.doesNotMatch(d.stderr(), /SIGKILL/);
  assert.ok(!alive(pid));
});

test("SIGTERM to the watchdog stops the daemon with it", async () => {
  const f = fixture({ SOULSEEK_IDLE_TIMEOUT_SECS: "60" });
  setState(f, { downloads: [{ filename: "a", status: { state: "queued" } }] });
  const d = start(f);
  const pid = await daemonPid(f);
  await sleep(300);
  d.child.kill("SIGTERM");
  const { code } = await d.exit;
  assert.equal(code, 0);
  assert.ok(events(f).includes("sigterm"));
  assert.ok(!alive(pid));
});

test("SIGKILL to the watchdog still takes the daemon down", async () => {
  const f = fixture({ SOULSEEK_IDLE_TIMEOUT_SECS: "60" });
  const d = start(f);
  const pid = await daemonPid(f);
  d.child.kill("SIGKILL");
  await d.exit;
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
  assert.ok(!alive(pid), "the daemon was orphaned");
});

test("daemon control subcommands run directly, without the watchdog", () => {
  const f = fixture();
  for (const sub of ["status", "stop", "token"]) {
    const r = run(f, ["daemon", sub, "--json"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `passthrough daemon ${sub} --json\n`);
  }
  assert.ok(!existsSync(join(f.state, "pid")));
});

test("the config is seeded with no shares, and never overwritten", () => {
  const f = fixture();
  run(f, ["config", "list"]);
  const config = join(f.env.HOME!, ".config", "soulseek-rs", "config.toml");
  assert.match(readFileSync(config, "utf8"), /^shared_dirs = \[\]$/m);
  writeFileSync(config, 'shared_dirs = ["/music"]\n');
  run(f, ["config", "list"]);
  assert.equal(readFileSync(config, "utf8"), 'shared_dirs = ["/music"]\n');

  const g = fixture({ XDG_CONFIG_HOME: join(tmpdir(), `slsk-xdg-${process.pid}`) });
  run(g, ["search", "x"]);
  assert.match(readFileSync(join(g.env.XDG_CONFIG_HOME!, "soulseek-rs", "config.toml"), "utf8"), /shared_dirs = \[\]/);
});

test("credentials come from the agent secrets, never argv", () => {
  const f = fixture();
  writeFileSync(join(f.secrets, "soulseek-username"), "someone\n");
  writeFileSync(join(f.secrets, "soulseek-password"), "hunter2\n");
  const r = run(f, ["search", "aphex"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  const seen = JSON.parse(readFileSync(join(f.state, "invocation.json"), "utf8"));
  assert.deepEqual(seen.argv, ["search", "aphex"]);
  assert.equal(seen.env.SOULSEEK_USERNAME, "someone");
  assert.match(seen.env.SOULSEEK_PASSWORD_CMD, /cat .*soulseek-password$/);
  assert.ok(!JSON.stringify(seen).includes("hunter2"), "the password reached the child directly");
});

test("explicit credentials win over the agent secrets", () => {
  const f = fixture({ SOULSEEK_PASSWORD_CMD: "pass show slsk" });
  writeFileSync(join(f.secrets, "soulseek-username"), "someone");
  writeFileSync(join(f.secrets, "soulseek-password"), "hunter2");
  run(f, ["--username", "other", "search", "x"]);
  const seen = JSON.parse(readFileSync(join(f.state, "invocation.json"), "utf8"));
  assert.equal(seen.env.SOULSEEK_USERNAME, undefined);
  assert.equal(seen.env.SOULSEEK_PASSWORD_CMD, "pass show slsk");
});

test("a network command without credentials explains how to store them", () => {
  const f = fixture();
  const r = run(f, ["search", "x"]);
  assert.match(r.stderr, /secret add soulseek-username --allow-agents/);
  assert.match(r.stderr, /secret add soulseek-password --allow-agents/);
  assert.match(r.stderr, /secret apply/);
  assert.equal(run(f, ["config", "list"]).stderr, "");
  assert.equal(run(f, ["daemon", "status"]).stderr, "");
});
