import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage, isObject } from "./json-object.js";

const minute = 60_000;
const renewBefore = 120 * minute;
// Attempts run every five minutes, so a short outage is retried for an hour before anyone hears of it.
const alertBefore = 60 * minute;
const alertAfterFailures = 3;

type Login =
  | { kind: "none" }
  | { kind: "signed-out" }
  | { kind: "signed-in"; accessToken: string; expiresAt: number };

interface State {
  failures: number;
  alerted: boolean;
}

function parseLogin(text: string): Login {
  const parsed: unknown = JSON.parse(text);
  const oauth = isObject(parsed) ? parsed["claudeAiOauth"] : undefined;
  if (!isObject(oauth)) return { kind: "none" };
  const { accessToken, refreshToken, expiresAt } = oauth;
  // Claude Code empties the tokens when Anthropic refuses the refresh token.
  if (typeof accessToken !== "string" || !accessToken || typeof refreshToken !== "string" || !refreshToken) {
    return { kind: "signed-out" };
  }
  return { kind: "signed-in", accessToken, expiresAt: typeof expiresAt === "number" ? expiresAt : 0 };
}

async function readLogin(file: string): Promise<Login> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "none" };
    throw error;
  }
  return parseLogin(text);
}

// Claude Code renews a login only within minutes of its expiry, or when the API refuses its access
// token. This stands in for the API on loopback and refuses the current token, so Claude Code itself
// renews early, under its own locks, and sends no prompt to Anthropic.
async function refuseToken(accessToken: string): Promise<{ url: string; close: () => void }> {
  const server = createServer((request, response) => {
    request.resume();
    const current = request.headers.authorization === `Bearer ${accessToken}`;
    response.writeHead(current ? 401 : 400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        type: "error",
        error: current
          ? { type: "authentication_error", message: "OAuth token has expired." }
          : { type: "invalid_request_error", message: "The login is renewed." },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const passedOn = ["HOME", "PATH", "USER", "LOGNAME", "LANG", "TMPDIR", "XDG_RUNTIME_DIR"];
const proxies = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

async function runClaude(claude: string, accessToken: string, directory: string, timeout: number): Promise<void> {
  const api = await refuseToken(accessToken);
  try {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_BASE_URL: api.url,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    for (const name of [...passedOn, ...proxies]) if (process.env[name]) env[name] = process.env[name];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        claude,
        [
          "--print",
          "--model=haiku",
          "--tools=",
          "--setting-sources=",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
          "renew",
        ],
        { cwd: directory, env, stdio: "ignore", timeout },
      );
      child.once("error", reject);
      child.once("close", () => resolve());
    });
  } finally {
    api.close();
  }
}

async function readState(file: string): Promise<State> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (isObject(parsed)) {
      return { failures: Number(parsed["failures"]) || 0, alerted: parsed["alerted"] === true };
    }
  } catch {
    // Missing or unreadable, so nothing has failed yet.
  }
  return { failures: 0, alerted: false };
}

async function notify(command: string, title: string, body: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, ["--urgency=critical", "--app-name=Claude login", "--expire-time=0", title, body], {
      stdio: "ignore",
      timeout: 10_000,
    });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

const { values } = parseArgs({
  options: {
    claude: { type: "string" },
    "notify-send": { type: "string" },
    credentials: { type: "string" },
    state: { type: "string" },
  },
});
const { claude, credentials, state: directory, "notify-send": notifySend } = values;
if (!claude || !credentials || !directory || !notifySend) {
  process.stderr.write("usage: claude-login-renew --claude PATH --notify-send PATH --credentials FILE --state DIR\n");
  process.exit(2);
}

await mkdir(directory, { recursive: true, mode: 0o700 });
const work = join(directory, "work");
await mkdir(work, { recursive: true });
const stateFile = join(directory, "state.json");
const state = await readState(stateFile);

async function finish(next: State): Promise<void> {
  if (next.failures === state.failures && next.alerted === state.alerted) return;
  if (next.failures === 0 && !next.alerted) return rm(stateFile, { force: true });
  await writeFile(`${stateFile}.new`, JSON.stringify(next));
  await rename(`${stateFile}.new`, stateFile);
}

async function fail(reason: string, alert: boolean, title: string, body: string): Promise<void> {
  console.error(reason);
  const alerted = state.alerted || (alert && (await notify(notifySend!, title, body)));
  await finish({ failures: state.failures + 1, alerted });
  process.exitCode = 1;
}

const signedOut = [
  "Claude is signed out on this computer",
  "Claude Code could not renew its login. Run claude in a terminal, then /login. Scheduled runs and sandboxes fail until then.",
] as const;

const before = await readLogin(credentials);
if (before.kind === "none") {
  await finish({ failures: 0, alerted: false });
} else if (before.kind === "signed-out") {
  await fail("Claude Code is signed out.", true, ...signedOut);
} else if (before.expiresAt - Date.now() > renewBefore) {
  await finish({ failures: 0, alerted: false });
} else {
  let problem = "Claude Code ran, but the login did not change";
  try {
    await runClaude(claude, before.accessToken, work, 45_000);
  } catch (error) {
    problem = `Claude Code did not start: ${errorMessage(error)}`;
  }
  const after = await readLogin(credentials);
  const left = Math.round((before.expiresAt - Date.now()) / minute);
  if (after.kind === "signed-in" && after.accessToken !== before.accessToken && after.expiresAt > before.expiresAt) {
    console.log(`Renewed Claude's login; it lasts until ${new Date(after.expiresAt).toISOString()}.`);
    await finish({ failures: 0, alerted: false });
  } else if (after.kind === "signed-out") {
    await fail("Anthropic refused the refresh token, so Claude Code signed out.", true, ...signedOut);
  } else {
    await fail(
      `${problem}; ${left} minutes left.`,
      left * minute < alertBefore && state.failures + 1 >= alertAfterFailures,
      "Claude's login could not be renewed",
      `${left > 0 ? `It expires in ${left} minutes` : "It has expired"}. If claude doesn't answer in a terminal, run /login there. Details: journalctl --user -u claude-login-renew`,
    );
  }
}
