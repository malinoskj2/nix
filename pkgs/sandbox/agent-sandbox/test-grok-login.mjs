import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { GROK, RENEW, SYNC } = process.env;
const secret = () => randomBytes(18).toString("base64url");
const iso = (seconds) => new Date(Date.now() + seconds * 1000).toISOString().replace("Z", "000000Z");

function accessToken(issuer, seconds) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, sub: "user", aud: "client", iat: now - 60, exp: now + seconds };
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.${secret()}`;
}

function login(issuer, seconds, refreshToken = secret()) {
  return {
    [`${issuer}::client`]: {
      key: accessToken(issuer, seconds),
      auth_mode: "oidc",
      create_time: iso(-60),
      user_id: "user",
      refresh_token: refreshToken,
      expires_at: iso(seconds),
      oidc_issuer: issuer,
      oidc_client_id: "client",
    },
  };
}

async function signInServer(t, valid) {
  const seen = { refreshes: [], refused: 0 };
  let current = valid;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => (body += data));
    request.on("end", () => {
      const send = (status, value) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      const issuer = `http://127.0.0.1:${server.address().port}`;
      if (request.url.includes("/.well-known/")) {
        return send(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (request.url === "/token") {
        const token = new URLSearchParams(body).get("refresh_token");
        seen.refreshes.push(token);
        if (token !== current) {
          seen.refused++;
          return send(400, { error: "invalid_grant" });
        }
        current = secret();
        const access = accessToken(issuer, 3600);
        return send(200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: current });
      }
      if (request.url.endsWith("/models")) return send(200, { object: "list", data: [{ id: "test", object: "model" }] });
      send(404, {});
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { seen, issuer: `http://127.0.0.1:${server.address().port}` };
}

async function computer(t) {
  const root = await mkdtemp(join(tmpdir(), "grok-login-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const sandbox = join(home, ".local/share/agent-sandbox/home");
  await mkdir(join(home, ".grok"), { recursive: true });
  await mkdir(join(sandbox, ".grok"), { recursive: true });
  return {
    home,
    sandbox,
    hostFile: join(home, ".grok/auth.json"),
    sandboxFile: join(sandbox, ".grok/auth.json"),
    notices: join(root, "notices"),
  };
}

function run(program, { home, notices }, issuer, more = {}) {
  const environment = {
    HOME: home,
    PATH: process.env.PATH,
    NOTICES: notices,
    DISABLE_TELEMETRY: "1",
    AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB: process.env.AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB,
    AGENT_SANDBOX_GROK_CREDENTIALS_LIB: process.env.AGENT_SANDBOX_GROK_CREDENTIALS_LIB,
    ...(issuer && {
      GROK_OAUTH2_ISSUER: issuer,
      GROK_OAUTH2_CLIENT_ID: "client",
      GROK_CLI_CHAT_PROXY_BASE_URL: `${issuer}/v1`,
      GROK_XAI_API_BASE_URL: `${issuer}/v1`,
    }),
    ...more,
  };
  return new Promise((resolve) => {
    execFile(program[0], program.slice(1), { env: environment, timeout: 60_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? error.signal) : 0, stdout, stderr }),
    );
  });
}

const sync = ["bash", "-eu", "-o", "pipefail", SYNC];
const renew = ["bash", "-eu", "-o", "pipefail", RENEW];
const read = async (file) => JSON.parse(await readFile(file, "utf8"));
const save = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 });

test("a sandbox gets the login without its refresh token, and only once", async (t) => {
  const place = await computer(t);
  const host = login("https://auth.example", 3600);
  const [name] = Object.keys(host);
  host["xai::api_key"] = { key: secret(), auth_mode: "api_key" };
  await save(place.hostFile, host);
  assert.equal((await run(sync, place)).code, 0);
  const given = await read(place.sandboxFile);
  const { refresh_token: _, ...expected } = host[name];
  assert.deepEqual(given, { [name]: expected });
  const made = await lstat(place.sandboxFile);
  assert.equal(made.mode & 0o777, 0o600);
  assert.equal((await run(sync, place)).code, 0);
  assert.equal((await lstat(place.sandboxFile)).ino, made.ino);
  assert.deepEqual(await readdir(join(place.sandbox, "../credential-staging")), []);
  assert.deepEqual(await read(place.hostFile), host);
});

test("an expired, missing or broken host login leaves the sandbox's alone", async (t) => {
  const place = await computer(t);
  const own = login("https://auth.example", 3600);
  await save(place.sandboxFile, own);
  assert.equal((await run(sync, place)).code, 0);
  assert.deepEqual(await read(place.sandboxFile), own);
  await save(place.hostFile, login("https://auth.example", -5));
  assert.equal((await run(sync, place)).code, 0);
  assert.deepEqual(await read(place.sandboxFile), own);
  await writeFile(place.hostFile, "{");
  const broken = await run(sync, place);
  assert.equal(broken.code, 0);
  assert.match(broken.stderr, /not readable JSON/);
  assert.deepEqual(await read(place.sandboxFile), own);
});

test("links in the sandbox's home never reach another file", async (t) => {
  const place = await computer(t);
  await save(place.hostFile, login("https://auth.example", 3600));
  const victim = join(place.home, "victim");
  await mkdir(victim);
  await writeFile(join(victim, "auth.json"), "untouched");
  await symlink(join(victim, "auth.json"), place.sandboxFile);
  assert.equal((await run(sync, place)).code, 0);
  assert.equal(await readFile(join(victim, "auth.json"), "utf8"), "untouched");
  assert.ok((await lstat(place.sandboxFile)).isFile());
  await rm(join(place.sandbox, ".grok"), { recursive: true });
  await symlink(victim, join(place.sandbox, ".grok"));
  const refused = await run(sync, place);
  assert.equal(refused.code, 0);
  assert.match(refused.stderr, /not a plain folder/);
  assert.equal(await readFile(join(victim, "auth.json"), "utf8"), "untouched");
});

test("the host renews early, and the sandbox's Grok works with each login and never renews", async (t) => {
  const first = secret();
  const { seen, issuer } = await signInServer(t, first);
  const place = await computer(t);
  await save(place.hostFile, login(issuer, 7200, first));
  assert.deepEqual(await run(renew, place, issuer), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(seen.refreshes, []);

  await save(place.hostFile, login(issuer, 900, first));
  await run(sync, place, issuer);
  const inSandbox = { ...place, home: place.sandbox };
  const models = [GROK, "models"];
  assert.match((await run(models, inSandbox, issuer)).stdout, /You are logged in/);
  assert.deepEqual(seen.refreshes, []);

  const renewed = await run(renew, place, issuer);
  assert.equal(renewed.code, 0, renewed.stderr);
  assert.match(renewed.stdout, /^Renewed Grok's login/);
  assert.deepEqual(seen.refreshes, [first]);
  const [old] = Object.values(await read(place.sandboxFile));
  await run(sync, place, issuer);
  const [next] = Object.values(await read(place.sandboxFile));
  assert.notEqual(next.key, old.key);
  assert.equal(next.refresh_token, undefined);
  assert.match((await run(models, inSandbox, issuer)).stdout, /You are logged in/);

  await save(place.sandboxFile, { [`${issuer}::client`]: { ...old, expires_at: iso(-5) } });
  assert.match((await run(models, inSandbox, issuer)).stdout, /not authenticated/);
  await run(sync, place, issuer);
  assert.match((await run(models, inSandbox, issuer)).stdout, /You are logged in/);
  assert.deepEqual(seen.refreshes, [first]);
});

test("a refused renewal tells Jesse once", async (t) => {
  const { seen, issuer } = await signInServer(t, secret());
  const place = await computer(t);
  await save(place.hostFile, login(issuer, 900));
  const refused = await run(renew, place, issuer);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /signed out/);
  assert.equal(seen.refused > 0, true);
  assert.equal(existsSync(place.notices), true);
  const notices = await readFile(place.notices, "utf8");
  assert.deepEqual(await run(renew, place, issuer), { code: 0, stdout: "", stderr: "" });
  assert.equal(await readFile(place.notices, "utf8"), notices);
});
