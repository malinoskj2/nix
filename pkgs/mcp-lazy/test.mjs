import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const lazy = process.argv[2] ?? fileURLToPath(new URL("./mcp-lazy.mjs", import.meta.url));
const server = `
  const { appendFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const record = event => appendFileSync("events", event + "\\n");
  const answer = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  let held, attached, idle;
  const pid = process.pid;
  const input = createInterface({ input: process.stdin });
  const legacy = process.env.LEGACY === "1";
  input.on("close", () => {
    record("eof");
    process.exit(legacy ? 0 : 1);
  });
  input.on("line", line => {
    const { method, id, params } = JSON.parse(line);
    if (method === "initialize") {
      record("init " + params.clientInfo.name);
      answer(id, {});
      return;
    }
    if (method === "notifications/initialized") return;
    if (method === "notifications/cancelled") {
      record("cancel " + params.requestId);
      return;
    }
    const name = params.name;
    record(name);
    clearTimeout(idle);
    if (name === "hold") {
      held = id;
      return;
    }
    if (name === "finish") {
      answer(held, { pid });
      held = undefined;
    }
    if (name === "attach") attached = true;
    if (name === "detach") attached = false;
    if (name === "crash") process.exit(23);
    if (name === "background") {
      setTimeout(() => {
        record("job finished");
        process.exit(0);
      }, 200);
    } else if (!legacy && held === undefined && !attached) {
      idle = setTimeout(() => process.exit(0), 150);
    }
    answer(id, { pid });
  });
  setTimeout(() => process.exit(19), 5000).unref();
`;

function fixture(t, seconds = 15) {
  const cwd = mkdtempSync(join(tmpdir(), "mcp-lazy-"));
  const path = join(cwd, "manifest");
  writeFileSync(path, JSON.stringify({
    initialize: { protocolVersion: "2025-11-25", _meta: { "zword/launch": { idle_shutdown_secs: seconds } } },
    results: { "tools/list": { tools: [{ name: "catalog" }] } },
  }));
  const events = join(cwd, "events");
  writeFileSync(events, "");
  const proxy = spawn(process.execPath, [lazy, "--manifest", path, "--", process.execPath, "-e", server], {
    cwd, env: { LEGACY: seconds === 0 ? "1" : "0" },
  });
  const closed = once(proxy, "close");
  t.after(async () => {
    proxy.stdin.end();
    await closed;
    rmSync(cwd, { recursive: true, force: true });
  });
  const replies = createInterface({ input: proxy.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params = {}) => proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const read = async id => {
    const { value, done } = await replies.next();
    assert(!done, "proxy closed before replying");
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    return reply;
  };
  send(0, "initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "same-client" } });
  send(undefined, "notifications/initialized");
  const call = (id, name) => send(id, "tools/call", { name });
  return { proxy, closed, send, read, call, log: () => readFileSync(events, "utf8").trim().split("\n").filter(Boolean) };
}

test("catalog probes stay local, overlapping calls and an attached client keep their server", async t => {
  const { send, read, call, log } = fixture(t);
  assert.equal((await read(0)).result.protocolVersion, "2025-06-18");
  for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
    send(1, method);
    assert.equal((await read(1)).error.code, -32601);
  }
  send(2, "tools/list", { cursor: "" });
  assert.equal((await read(2)).result.tools[0].name, "catalog");
  assert.deepEqual(log(), []);
  call("mcp-lazy-initialize", "hold");
  call(3, "second");
  const { pid } = (await read(3)).result;
  send(undefined, "notifications/cancelled", { requestId: "mcp-lazy-initialize" });
  await delay(300);
  call(4, "attach");
  assert.equal((await read(4)).result.pid, pid);
  call(5, "finish");
  assert.equal((await read("mcp-lazy-initialize")).result.pid, pid);
  assert.equal((await read(5)).result.pid, pid);
  await delay(300);
  call(6, "detach");
  assert.equal((await read(6)).result.pid, pid);
  assert.deepEqual(log(), ["init same-client", "hold", "second", "cancel mcp-lazy-initialize", "attach", "finish", "detach"]);
});

test("cancelling while the server initializes withdraws only that queued request", async t => {
  const { proxy, call, send, read, log } = fixture(t);
  await read(0);
  proxy.stdin.cork();
  call(1, "withdrawn");
  call("1", "keep");
  send(undefined, "notifications/cancelled", { requestId: 1 });
  proxy.stdin.uncork();
  assert((await read("1")).result.pid > 0);
  assert.deepEqual(log(), ["init same-client", "keep"]);
});

test("a cancelled call with no reply does not hide another lost reply or replay either call", async t => {
  const { call, send, read, log } = fixture(t);
  await read(0);
  call(0, "hold");
  call(1, "started");
  assert((await read(1)).result.pid > 0);
  send(undefined, "notifications/cancelled", { requestId: 0 });
  call(2, "crash");
  assert.match((await read(2)).error.message, /Outcome unknown/);
  call(3, "resumed");
  assert((await read(3)).result.pid > 0);
  assert.deepEqual(log(), ["init same-client", "hold", "started", "cancel 0", "crash", "init same-client", "resumed"]);
});

test("a lost reply is reported once and never replayed on the next start", async t => {
  const { call, read, log } = fixture(t);
  await read(0);
  call(1, "answered");
  call("1", "crash");
  assert((await read(1)).result.pid > 0);
  assert.match((await read("1")).error.message, /Outcome unknown/);
  call("1", "next");
  assert((await read("1")).result.pid > 0);
  assert.deepEqual(log(), ["init same-client", "answered", "crash", "init same-client", "next"]);
});

test("disconnect during startup lets a background job finish after its reply", async t => {
  const { proxy, closed, call, read, log } = fixture(t);
  await read(0);
  call(1, "background");
  proxy.stdin.end();
  assert((await read(1)).result.pid > 0);
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(log(), ["init same-client", "background", "job finished"]);
});

test("an existing server without native idle shutdown keeps ordinary stdio ownership", async t => {
  const { proxy, closed, call, read, log } = fixture(t, 0);
  await read(0);
  call(1, "first");
  const { pid } = (await read(1)).result;
  await delay(300);
  call(2, "second");
  assert.equal((await read(2)).result.pid, pid);
  proxy.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(log(), ["init same-client", "first", "second", "eof"]);
});
