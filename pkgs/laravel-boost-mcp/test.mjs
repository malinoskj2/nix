import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const { CONTAINER, FAKE_PHP, HOST } = process.env;
const boostProject = ["artisan", "composer.json", "vendor/autoload.php", "vendor/laravel/boost/composer.json"];

function project(t, files, cwd = join(tmpdir(), "approved")) {
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), "");
  }
  return cwd;
}

const runs = (cwd) =>
  existsSync(join(cwd, "runs")) ? readFileSync(join(cwd, "runs"), "utf8").trim().split("\n").map((run) => JSON.parse(run)) : [];

function connect(t, launcher, cwd, path = "/absent") {
  const child = spawn(launcher, { cwd, env: { PATH: path, TMPDIR: tmpdir(), TRUSTED_PROJECTS: cwd }, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (id, method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const { value, done } = await lines.next();
    assert(!done, "the launcher closed before replying");
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    return reply;
  };
  const initialize = () =>
    ask(0, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "client", version: "1" } });
  return { child, closed, ask, initialize };
}

for (const [where, launcher, files] of [
  ["on the host", HOST, boostProject],
  ["outside a Laravel project", CONTAINER, ["composer.json", "vendor/autoload.php"]],
  ["in a Laravel project without Boost", CONTAINER, ["artisan", "composer.json", "vendor/autoload.php"]],
  ["before composer install", CONTAINER, ["artisan", "composer.json", "composer.lock"]],
]) {
  test(`${where} it offers no tools and runs no PHP`, async (t) => {
    const cwd = project(t, files);
    const { child, closed, ask, initialize } = connect(t, launcher, cwd, join(FAKE_PHP, "bin"));
    assert.equal((await initialize()).result.serverInfo.name, "Laravel Boost");
    assert.deepEqual((await ask(1, "tools/list")).result, { tools: [] });
    assert((await ask(2, "tools/call", { name: "tinker" })).error);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(runs(cwd), []);
  });
}

test("a checkout cannot grant itself permission to run PHP during discovery", async (t) => {
  const review = mkdtempSync(join(tmpdir(), "approved-review-"));
  const cwd = project(t, [...boostProject, ".env", ".mcp.json", ".laravel-boost"], review);
  symlinkSync(join(FAKE_PHP, "bin/php"), join(cwd, "php"));
  const { ask, initialize } = connect(t, CONTAINER, cwd, cwd);
  await initialize();
  assert.deepEqual((await ask(1, "tools/list")).result, { tools: [] });
  assert((await ask(2, "tools/call", { name: "tinker" })).error);
  assert.deepEqual(runs(cwd), []);
});

test("a Boost project's PHP runs once for its tools and then from the first call on", async (t) => {
  const cwd = project(t, boostProject);
  const { child, closed, ask, initialize } = connect(t, CONTAINER, cwd);
  await initialize();
  assert.deepEqual(runs(cwd), []);

  assert.deepEqual((await ask(1, "tools/list")).result.tools.map(({ name }) => name), ["database-schema", "tinker"]);
  assert.equal((await ask(2, "resources/list")).result.resources.length, 1);
  assert.deepEqual((await ask(3, "prompts/list")).result, { prompts: [] });
  const run = { php: join(FAKE_PHP, "bin/php"), args: ["artisan", "boost:mcp"] };
  assert.deepEqual(runs(cwd), [run]);

  const { pid } = (await ask(4, "tools/call", { name: "tinker" })).result;
  await delay(300);
  assert.equal((await ask(5, "tools/call", { name: "tinker" })).result.pid, pid);
  assert.deepEqual(runs(cwd), [run, run]);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test("the project's own PHP comes first", async (t) => {
  const cwd = project(t, boostProject);
  mkdirSync(join(cwd, "bin"));
  symlinkSync(join(FAKE_PHP, "bin/php"), join(cwd, "bin/php"));
  const { ask, initialize } = connect(t, CONTAINER, cwd, join(cwd, "bin"));
  await initialize();
  assert.equal((await ask(1, "tools/list")).result.tools.length, 2);
  assert.equal(runs(cwd)[0].php, join(cwd, "bin/php"));
});

test("a Boost that doesn't start is an error, never an empty list", async (t) => {
  const cwd = project(t, [...boostProject, "broken"]);
  const { ask, initialize } = connect(t, CONTAINER, cwd);
  await initialize();
  assert.match((await ask(1, "tools/list")).error.message, /did not say what it offers/);
});
