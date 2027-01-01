import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createProxy } from "node:http";
import { createServer as createTls } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const { CLAUDE, RENEW, SYNC, TEST_CA, TEST_CERT, TEST_KEY } = process.env;
const hour = 3_600_000;

// Stands in for Anthropic: an HTTPS proxy that answers every host itself and forwards nothing.
// Refresh tokens work once, as they do for real.
async function anthropic(t) {
  const api = { access: new Set(["access-1"]), refresh: "refresh-1", down: false, exchanges: [], messages: [] };
  let issued = 1;
  const answer = (request, response, body) => {
    const reply = (code, value) => {
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const token = request.headers.authorization?.replace("Bearer ", "");
    const path = request.url.split("?")[0];
    if (path.endsWith("/oauth/token")) {
      const { refresh_token: used } = JSON.parse(body);
      api.exchanges.push(used);
      if (api.down) return reply(503, { error: "unavailable" });
      if (used !== api.refresh) return reply(400, { error: "invalid_grant" });
      issued += 1;
      api.refresh = `refresh-${issued}`;
      api.access.add(`access-${issued}`);
      return reply(200, {
        token_type: "Bearer",
        access_token: `access-${issued}`,
        refresh_token: api.refresh,
        expires_in: 28_800,
        scope: scopes.join(" "),
      });
    }
    if (path === "/v1/messages") {
      api.messages.push(token);
      if (!api.access.has(token)) {
        return reply(401, { type: "error", error: { type: "authentication_error", message: "OAuth token has expired." } });
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const usage = { input_tokens: 1, output_tokens: 1 };
      const message = { id: "msg_1", type: "message", role: "assistant", model: JSON.parse(body).model, content: [], usage };
      for (const event of [
        { type: "message_start", message },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `answered ${token}` } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
        { type: "message_stop" },
      ]) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      return response.end();
    }
    return reply(404, { type: "error", error: { type: "not_found_error", message: "not in this test" } });
  };
  const tls = createTls({ key: await readFile(TEST_KEY), cert: await readFile(TEST_CERT) }, (request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => answer(request, response, body));
  });
  const proxy = createProxy((_, response) => response.writeHead(502).end());
  proxy.on("connect", (_, socket) => {
    socket.on("error", () => {});
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    tls.emit("connection", socket);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  api.url = `http://127.0.0.1:${proxy.address().port}`;
  return api;
}

const scopes = ["user:inference", "user:profile", "user:sessions:claude_code"];
const login = (number, left, renewable = true) => ({
  claudeAiOauth: {
    accessToken: `access-${number}`,
    ...(renewable ? { refreshToken: `refresh-${number}`, refreshTokenExpiresAt: Date.now() + 700 * hour } : {}),
    expiresAt: Date.now() + left,
    scopes,
    subscriptionType: "max",
  },
});

async function home(t, credentials) {
  const directory = await mkdtemp(join(tmpdir(), "claude-login-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(directory, ".claude"));
  await mkdir(join(directory, "work"));
  await writeFile(join(directory, ".claude.json"), '{"hasCompletedOnboarding":true}');
  const file = join(directory, ".claude/.credentials.json");
  const put = async (value) => {
    await writeFile(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
    await rename(`${file}.new`, file);
  };
  if (credentials) await put(credentials);
  return { directory, file, put, oauth: async () => JSON.parse(await readFile(file, "utf8")).claudeAiOauth };
}

const environment = (place, api) => ({
  HOME: place.directory,
  PATH: process.env.PATH,
  HTTPS_PROXY: api.url,
  HTTP_PROXY: api.url,
  NODE_EXTRA_CA_CERTS: TEST_CA,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
});

async function run(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
  return { code, output };
}

async function renew(place, api) {
  const notify = join(place.directory, "notify-send");
  await writeFile(notify, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${place.directory}/alerts"\n`);
  await chmod(notify, 0o755);
  const result = await run(
    process.execPath,
    [RENEW, "--claude", CLAUDE, "--notify-send", notify, "--credentials", place.file, "--state", `${place.directory}/state`],
    { env: environment(place, api) },
  );
  assert.doesNotMatch(result.output, /(access|refresh)-\d/);
  return result;
}

const alerts = async (place) =>
  (await readFile(join(place.directory, "alerts"), "utf8").catch(() => "")).split("\n").filter(Boolean);

function chat(t, place, api) {
  const child = spawn(
    CLAUDE,
    ["--print", "--verbose", "--model=haiku", "--input-format=stream-json", "--output-format=stream-json"],
    { cwd: join(place.directory, "work"), env: environment(place, api), stdio: ["pipe", "pipe", "ignore"] },
  );
  t.after(() => child.kill("SIGKILL"));
  const waiting = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "result") waiting.shift()?.(message.result);
  });
  return (content) =>
    new Promise((resolve) => {
      waiting.push(resolve);
      child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    });
}

async function sync(host, sandbox) {
  await mkdir(join(host.directory, "data/agent-sandbox"), { recursive: true });
  const result = await run("bash", ["-o", "errexit", "-o", "nounset", "-o", "pipefail", SYNC, sandbox.directory], {
    env: { ...process.env, HOME: host.directory, XDG_DATA_HOME: join(host.directory, "data") },
  });
  assert.equal(result.code, 0, result.output);
}

test("renews two hours early through Claude Code, sending no prompt", async (t) => {
  const api = await anthropic(t);
  const host = await home(t, login(1, 1.9 * hour));
  const result = await renew(host, api);
  assert.equal(result.code, 0, result.output);
  const oauth = await host.oauth();
  assert.equal(oauth.accessToken, "access-2");
  assert.equal(oauth.refreshToken, "refresh-2");
  assert.ok(oauth.expiresAt > Date.now() + 7 * hour);
  assert.deepEqual(api.exchanges, ["refresh-1"]);
  assert.deepEqual(api.messages, []);
  assert.deepEqual(await alerts(host), []);
});

test("leaves a login with more than two hours alone", async (t) => {
  const api = await anthropic(t);
  const host = await home(t, login(1, 2.1 * hour));
  assert.equal((await renew(host, api)).code, 0);
  assert.deepEqual(api.exchanges, []);
});

test("renews an expired login once", async (t) => {
  const api = await anthropic(t);
  const host = await home(t, login(1, -hour));
  assert.equal((await renew(host, api)).code, 0);
  assert.equal((await host.oauth()).accessToken, "access-2");
  assert.deepEqual(api.exchanges, ["refresh-1"]);
});

test("spends the refresh token once beside a chat and other renewals", async (t) => {
  const api = await anthropic(t);
  const host = await home(t, login(1, hour));
  const ask = chat(t, host, api);
  assert.equal(await ask("one"), "answered access-1");
  api.access.delete("access-1");
  const [answer, ...renewals] = await Promise.all([ask("two"), renew(host, api), renew(host, api)]);
  assert.equal(answer, "answered access-2");
  for (const { code, output } of renewals) assert.equal(code, 0, output);
  assert.deepEqual(api.exchanges, ["refresh-1"]);
});

test("alerts once when Anthropic refuses the refresh token, and again only after a new login", async (t) => {
  const api = await anthropic(t);
  api.refresh = "refresh-used-elsewhere";
  const host = await home(t, login(1, hour));
  for (let attempt = 0; attempt < 3; attempt++) assert.equal((await renew(host, api)).code, 1);
  assert.equal((await alerts(host)).length, 1);
  assert.match((await alerts(host))[0], /signed out/);
  assert.deepEqual(api.exchanges, ["refresh-1"]);
  await host.put(login(1, 8 * hour));
  assert.equal((await renew(host, api)).code, 0);
  await host.put(login(1, hour));
  assert.equal((await renew(host, api)).code, 1);
  assert.equal((await alerts(host)).length, 2);
});

test("keeps the login through an outage and alerts once it is close to expiring", async (t) => {
  const api = await anthropic(t);
  api.down = true;
  const host = await home(t, login(1, 1.9 * hour));
  for (let attempt = 0; attempt < 3; attempt++) assert.equal((await renew(host, api)).code, 1);
  assert.equal((await host.oauth()).refreshToken, "refresh-1");
  assert.deepEqual(await alerts(host), []);
  await host.put(login(1, 0.5 * hour));
  for (let attempt = 0; attempt < 2; attempt++) await renew(host, api);
  assert.equal((await alerts(host)).length, 1);
  api.down = false;
  assert.equal((await renew(host, api)).code, 0);
  assert.equal((await host.oauth()).accessToken, "access-2");
});

test("a running sandbox chat takes up each new token and never sees a refresh token", async (t) => {
  const api = await anthropic(t);
  const host = await home(t, login(1, hour));
  const sandbox = await home(t);
  await sync(host, sandbox);
  assert.equal((await stat(sandbox.file)).mode & 0o777, 0o600);
  const ask = chat(t, sandbox, api);
  assert.equal(await ask("one"), "answered access-1");
  assert.equal((await renew(host, api)).code, 0);
  api.access.delete("access-1");
  await sync(host, sandbox);
  assert.equal(await ask("two"), "answered access-2");
  assert.doesNotMatch(await readFile(sandbox.file, "utf8"), /refresh/i);
});

test("a sandbox chat with an expired token keeps its file and recovers with the next one", async (t) => {
  const api = await anthropic(t);
  const sandbox = await home(t, login(0, -hour, false));
  const ask = chat(t, sandbox, api);
  const before = await readFile(sandbox.file, "utf8");
  assert.match(await ask("one"), /authenticate/);
  await sleep(500);
  assert.equal(await readFile(sandbox.file, "utf8"), before);
  assert.deepEqual(api.exchanges, []);
  await sync(await home(t, login(1, 8 * hour)), sandbox);
  assert.equal(await ask("two"), "answered access-1");
});
