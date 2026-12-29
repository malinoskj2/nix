import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const lazy = process.argv[2] ?? "mcp-lazy";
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
  const proxy = spawn(lazy, ["--manifest", path, "--", process.execPath, "-e", server], {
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

const liveServer = `
  const { spawn } = require("node:child_process");
  const { existsSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const settings = JSON.parse(process.env.SETTINGS);
  if (settings.needs && !existsSync(settings.needs)) process.exit(3);
  const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const input = createInterface({ input: process.stdin });
  let helper;
  if (settings.stubborn) {
    helper = spawn("sleep", ["60"], { stdio: "ignore" }).pid;
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
  } else {
    input.on("close", () => process.exit(0));
  }
  input.on("line", line => {
    const { method, id, params } = JSON.parse(line);
    if (id === undefined) return;
    const page = Number(params?.cursor ?? 0);
    if (method === "tools/list" && settings.loop) {
      require("node:fs").appendFileSync("pages", ".");
      send({ id, result: { tools: [], nextCursor: settings.loop === "cycle" ? "1" : String(page + 1) } });
      return;
    }
    const results = {
      "initialize": () => ({
        protocolVersion: "2025-11-25",
        capabilities: settings.capabilities ?? { tools: {}, resources: {} },
        serverInfo: { name: "live", version: "1" },
        instructions: "asked for " + params.protocolVersion,
      }),
      "tools/list": () => ({
        tools: settings.tools.slice(page, page + 1),
        ...(page + 1 < settings.tools.length && { nextCursor: String(page + 1) }),
      }),
      "resources/list": () => ({ resources: [] }),
      "tools/call": () => ({ pid: process.pid, helper }),
    };
    if (method === settings.exitOn) process.exit(4);
    if (method in results) send({ id, result: results[method]() });
    else send({ id, error: { code: -32601, message: "Method not found" } });
  });
`;
const liveCommand = [process.execPath, "-e", liveServer];

function workdir(t) {
  const cwd = mkdtempSync(join(tmpdir(), "mcp-lazy-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function capture(cwd, settings) {
  const manifest = join(cwd, "manifest.json");
  const result = spawnSync(lazy, ["--capture", manifest, "--", ...liveCommand], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, SETTINGS: JSON.stringify(settings) }, timeout: 20000,
  });
  return { manifest, result };
}

function connect(t, cwd, manifest, settings) {
  const proxy = spawn(lazy, ["--manifest", manifest, "--", ...liveCommand], {
    cwd, env: { PATH: process.env.PATH, SETTINGS: JSON.stringify(settings) }, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = once(proxy, "close");
  t.after(async () => {
    proxy.stdin.end();
    await closed;
  });
  const lines = createInterface({ input: proxy.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params = {}) => proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const next = async () => {
    const { value, done } = await lines.next();
    assert(!done, "proxy closed before replying");
    return JSON.parse(value);
  };
  const ask = async (id, method, params) => {
    send(id, method, params);
    const reply = await next();
    assert.equal(reply.id, id, JSON.stringify(reply));
    return reply;
  };
  const initialize = () => ask(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "client", version: "1" } });
  return { proxy, closed, send, next, ask, initialize };
}

const running = pid => {
  try {
    return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
  } catch {
    return false;
  }
};

const children = pid => readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();

test("a capture keeps every page and the server's own JSON", t => {
  const cwd = workdir(t);
  const tools = [{ name: "b", inputSchema: { type: "object", properties: { z: {}, a: {} } } }, { name: "a" }];
  const { manifest, result } = capture(cwd, { tools });
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(manifest, "utf8");
  assert.equal(text.includes("\n"), false);
  assert(text.includes(JSON.stringify(tools)));
  const { initialize, results } = JSON.parse(text);
  assert.equal(initialize.instructions, "asked for 9999-12-31");
  assert.deepEqual(results, { "tools/list": { tools }, "resources/list": { resources: [] } });
});

test("a capture that misses anything fails", t => {
  const cwd = workdir(t);
  const tools = [{ name: "a" }];
  for (const [settings, reason] of [
    [{ tools, needs: join(cwd, "absent") }, /server (ended|closed)/],
    [{ tools, exitOn: "tools/list" }, /server ended during tools\/list/],
    [{ tools: [] }, /offers no tools/],
    [{ tools, capabilities: {} }, /offers no tools/],
    [{ tools, capabilities: { tools: {}, prompts: {} } }, /prompts\/list failed/],
  ]) {
    const { manifest, result } = capture(cwd, settings);
    assert.equal(result.status, 1, JSON.stringify(settings));
    assert.match(result.stderr, reason);
    assert.equal(existsSync(manifest), false);
  }
  assert.equal(spawnSync(lazy, ["--capture", "manifest.json"], { cwd }).status, 2);
});

for (const [loop, pages] of [["cycle", 2], ["endless", 128]]) {
  test(`discovery and live list comparison stop on cursor overflow (${loop})`, async t => {
    const cwd = workdir(t);
    const { result } = capture(cwd, { loop });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /listing (cursor|exceeded)/);
    const count = () => readFileSync(join(cwd, "pages"), "utf8").length;
    assert.equal(count(), pages);
    const { manifest } = capture(cwd, { tools: [{ name: "a" }] });
    const live = connect(t, cwd, manifest, { loop });
    await live.initialize();
    await live.ask(1, "tools/call");
    for (let i = 0; count() < pages * 2 && i < 100; i++) await delay(20);
    assert((await live.ask(2, "tools/call")).result.pid > 0);
    assert.equal(count(), pages * 2);
  });
}

test("a client's whole startup leaves the server alone", async t => {
  const cwd = workdir(t);
  const settings = { tools: [{ name: "a" }] };
  const { manifest } = capture(cwd, settings);
  const { proxy, ask, send, initialize } = connect(t, cwd, manifest, settings);
  assert.equal((await ask("server-discover-probe-1", "server/discover")).error.code, -32601);
  assert.equal((await ask(1, "tools/call", { name: "a" })).error.code, -32600);
  const { result } = await initialize();
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.equal(result.instructions, "asked for 9999-12-31");
  assert.deepEqual(result.capabilities, { tools: { listChanged: true }, resources: { listChanged: true } });
  send(undefined, "notifications/initialized");
  assert.deepEqual((await ask(2, "tools/list")).result, { tools: settings.tools });
  assert.deepEqual((await ask(3, "resources/list")).result, { resources: [] });
  for (const method of ["resources/templates/list", "prompts/list"]) {
    assert.equal((await ask(4, method)).error.code, -32601);
  }
  assert.deepEqual((await ask(5, "ping")).result, {});
  assert.equal(children(proxy.pid), "");
  const { pid } = (await ask(6, "tools/call", { name: "a" })).result;
  await delay(300);
  assert.equal((await ask(7, "tools/call", { name: "a" })).result.pid, pid);
});

test("a server whose tools differ from the capture has the client ask again", async t => {
  const cwd = workdir(t);
  const captured = [{ name: "a", description: "first" }, { name: "b" }];
  const { manifest } = capture(cwd, { tools: captured });

  const tools = [{ name: "a", description: "first" }, { name: "c" }];
  const changed = connect(t, cwd, manifest, { tools });
  await changed.initialize();
  assert.deepEqual((await changed.ask(1, "tools/list")).result, { tools: captured });
  assert((await changed.ask(2, "tools/call", { name: "a" })).result.pid > 0);
  assert.deepEqual(await changed.next(), { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  assert.deepEqual((await changed.ask(3, "tools/list")).result, { tools: [tools[0]], nextCursor: "1" });

  const same = connect(t, cwd, manifest, { tools: [{ name: "b" }, { description: "first", name: "a" }] });
  await same.initialize();
  assert((await same.ask(1, "tools/call", { name: "a" })).result.pid > 0);
  await delay(300);
  assert((await same.ask(2, "tools/call", { name: "a" })).result.pid > 0);
});

test("a server that cannot start yet is tried again by the next call", async t => {
  const cwd = workdir(t);
  const { manifest } = capture(cwd, { tools: [{ name: "a" }] });
  const needs = join(cwd, "display");
  const { ask, initialize } = connect(t, cwd, manifest, { tools: [{ name: "a" }], needs });
  await initialize();
  assert.match((await ask(1, "tools/call", { name: "a" })).error.message, /did not initialize/);
  assert.equal((await ask(2, "tools/list")).result.tools.length, 1);
  writeFileSync(needs, "");
  assert((await ask(3, "tools/call", { name: "a" })).result.pid > 0);
});

test("lists that no build could capture come from a short run of the server", async t => {
  const cwd = workdir(t);
  const manifest = join(cwd, "manifest.json");
  writeFileSync(manifest, JSON.stringify({
    initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, instructions: "fixed" },
  }));
  const needs = join(cwd, "installed");
  const tools = [{ name: "a" }, { name: "b" }];
  const { proxy, ask, initialize } = connect(t, cwd, manifest, { tools, needs });
  assert.equal((await ask(1, "tools/list")).error.code, -32600);
  assert.equal((await initialize()).result.instructions, "fixed");
  assert.equal(children(proxy.pid), "");
  assert.match((await ask(2, "tools/list")).error.message, /did not say what it offers/);

  writeFileSync(needs, "");
  assert.deepEqual((await ask(3, "tools/list")).result, { tools });
  await delay(100);
  assert.equal(children(proxy.pid), "");
  assert.deepEqual((await ask(4, "resources/list")).result, { resources: [] });
  assert.equal((await ask(5, "prompts/list")).error.code, -32601);
  assert.equal(children(proxy.pid), "");

  const { pid } = (await ask(6, "tools/call", { name: "a" })).result;
  await delay(300);
  assert.equal((await ask(7, "tools/call", { name: "a" })).result.pid, pid);
});

test("signals and a closed stdin leave nothing running", async t => {
  const cwd = workdir(t);
  const settings = { tools: [{ name: "a" }], stubborn: true };
  const { manifest } = capture(cwd, settings);

  const idle = connect(t, cwd, manifest, settings);
  await idle.initialize();
  idle.proxy.kill("SIGTERM");
  assert.deepEqual(await idle.closed, [0, null]);

  await Promise.all([proxy => proxy.kill("SIGTERM"), proxy => proxy.stdin.end()].map(async stop => {
    const { proxy, closed, ask, initialize } = connect(t, cwd, manifest, settings);
    await initialize();
    const { pid, helper } = (await ask(1, "tools/call", { name: "a" })).result;
    assert(running(pid) && running(helper));
    stop(proxy);
    assert.deepEqual(await closed, [1, null]);
    await delay(100);
    assert(!running(pid) && !running(helper));
  }));
});

const deafServer = `
  const { spawn } = require("node:child_process");
  const { appendFileSync, existsSync } = require("node:fs");
  const { first, ...rest } = JSON.parse(process.env.SETTINGS);
  const settings = first && !existsSync("pids") ? first : rest;
  const helper = spawn("sleep", ["60"], { stdio: "ignore" }).pid;
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  appendFileSync("pids", process.pid + " " + helper + " ");
  if (settings.reads) process.stdin.once("data", () => {
    process.stdin.pause();
    const answer = result => JSON.stringify({ jsonrpc: "2.0", id: "mcp-lazy-initialize",
      ...(settings.refuses ? { error: { code: -1, message: "refused" } } : { result }) }) + "\\n";
    process.stdout.write(answer({ capabilities: {} }), () => {
      if (settings.announce) console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/ready" }));
      if (settings.exits) process.exit(0);
      if (settings.answers) {
        process.stdin.once("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n", () => process.exit(0)));
        process.stdin.resume();
      }
      if (settings.floods) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(4e6) }) + "\\n");
    });
  });
`;

function connectDeaf(t, settings) {
  const cwd = workdir(t);
  const manifest = join(cwd, "manifest.json");
  const { idleExit } = settings;
  writeFileSync(manifest, JSON.stringify({
    initialize: { protocolVersion: "2025-11-25", ...(idleExit && { _meta: { "zword/launch": { idle_shutdown_secs: 15 } } }) },
    results: settings.discovery ? undefined : { "tools/list": { tools: [{ name: "a" }] } },
  }));
  const proxy = spawn(lazy, ["--manifest", manifest, "--", process.execPath, "-e", deafServer], {
    cwd, env: { PATH: process.env.PATH, SETTINGS: JSON.stringify(settings) }, stdio: ["pipe", "pipe", "ignore"],
  });
  proxy.stdin.on("error", () => {});
  const exited = once(proxy, "exit");
  const pids = () => existsSync(join(cwd, "pids")) ? readFileSync(join(cwd, "pids"), "utf8").trim().split(" ") : [];
  t.after(() => {
    proxy.kill("SIGKILL");
    for (const pid of pids().filter(running)) process.kill(pid, "SIGKILL");
  });
  const send = (id, method, params) => proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  send(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "client", version: "1" } });
  const call = bytes => send(1, "tools/call", { name: "a", arguments: { text: "x".repeat(bytes) } });
  return { proxy, exited, pids, call, send };
}

async function endsWithin(seconds, { exited, pids }) {
  const code = await Promise.race([exited, delay(seconds * 1000, "still running", { ref: false })]);
  assert.notEqual(code, "still running");
  await delay(100);
  assert(pids().length > 0);
  assert.deepEqual(pids().filter(running), []);
}

async function waitForServer({ pids }) {
  for (let i = 0; !pids().length && i < 100; i++) await delay(20);
  assert.equal(pids().length, 2);
}

const leave = {
  "a closed stdin": proxy => proxy.stdin.end(),
  "a signal": proxy => proxy.kill("SIGTERM"),
  "both": proxy => {
    proxy.stdin.end();
    proxy.kill("SIGTERM");
  },
};

for (const [how, stop] of Object.entries(leave)) {
  test(`${how} during uncaptured tool discovery kills the probe and its child`, async t => {
    const session = connectDeaf(t, { discovery: true });
    session.proxy.stdout.resume();
    session.send(1, "tools/list");
    await waitForServer(session);
    stop(session.proxy);
    await endsWithin(3, session);
  });
}

for (const idleExit of [false, true]) {
  test(`startup refuses excess calls without blocking shutdown (restartable: ${idleExit})`, async t => {
    const session = connectDeaf(t, { idleExit });
    const replies = createInterface({ input: session.proxy.stdout })[Symbol.asyncIterator]();
    await replies.next();
    for (let i = 1; i <= 257; i++) session.send(i, "tools/call");
    const { value } = await Promise.race([replies.next(), delay(3000, { value: "null" }, { ref: false })]);
    const reply = JSON.parse(value);
    assert.equal(reply?.id, 257);
    assert.match(reply.error.message, /pending messages/);
    await waitForServer(session);
    session.proxy.kill("SIGTERM");
    await endsWithin(9, session);
  });
}

test("a stalled server cannot buffer arbitrary notifications", async t => {
  const session = connectDeaf(t, { reads: true, announce: true });
  const replies = createInterface({ input: session.proxy.stdout })[Symbol.asyncIterator]();
  await replies.next();
  session.call(3e5);
  assert.match((await replies.next()).value, /notifications\/ready/);
  for (let i = 0; i < 600; i++) session.send(undefined, "notifications/progress");
  await endsWithin(3, session);
  assert.deepEqual(await session.exited, [1, null]);
});

test("a restartable server that refuses startup stays stopped until a new call", async t => {
  const session = connectDeaf(t, { idleExit: true, reads: true, refuses: true });
  const replies = createInterface({ input: session.proxy.stdout })[Symbol.asyncIterator]();
  await replies.next();
  for (const id of [1, 2]) {
    session.send(id, "tools/call");
    const { value } = await Promise.race([replies.next(), delay(3000, { value: "null" }, { ref: false })]);
    const reply = JSON.parse(value);
    assert.equal(reply?.id, id);
    assert.match(reply.error.message, /did not initialize/);
    assert.equal(session.pids().length, 2 * id);
  }
  session.proxy.stdin.end();
  await endsWithin(3, session);
});

describe("a peer that stops reading", { concurrency: true }, () => {
  for (const idleExit of [false, true]) {
    const kind = idleExit ? "restartable server" : "server";
    for (const [how, stop] of Object.entries(leave)) {
      test(`${how} ends a ${kind} that stopped reading`, async t => {
        const session = connectDeaf(t, { idleExit, reads: true });
        session.proxy.stdout.resume();
        session.call(3e5);
        await delay(1000);
        stop(session.proxy);
        await endsWithin(9, session);
      });

      test(`${how} ends a ${kind} whose client stopped reading`, async t => {
        const session = connectDeaf(t, { idleExit, reads: true, floods: true });
        session.call(idleExit ? 3e5 : 1);
        await delay(1000);
        stop(session.proxy);
        await endsWithin(14, session);
      });
    }

    test(`a signal ends a ${kind} that never read anything`, async t => {
      const session = connectDeaf(t, { idleExit });
      session.proxy.stdout.resume();
      session.call(3e5);
      await delay(1000);
      leave.both(session.proxy);
      await endsWithin(9, session);
    });
  }
});

async function onlyReply(session) {
  const replies = createInterface({ input: session.proxy.stdout })[Symbol.asyncIterator]();
  await replies.next();
  session.call(3e5);
  const { value } = await Promise.race([replies.next(), delay(5000, { value: '"no reply"' }, { ref: false })]);
  return JSON.parse(value);
}

test("a call that no server reads is sent to one more server at most", async t => {
  const session = connectDeaf(t, { idleExit: true, reads: true, exits: true });
  assert.match((await onlyReply(session)).error?.message, /Outcome unknown/);
  assert.equal(session.pids().length, 4);
});

test("a call that a retiring server never read is answered by the next one", async t => {
  const session = connectDeaf(t, { idleExit: true, reads: true, answers: true, first: { reads: true, exits: true } });
  assert.deepEqual(await onlyReply(session), { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(session.pids().length, 4);
});
