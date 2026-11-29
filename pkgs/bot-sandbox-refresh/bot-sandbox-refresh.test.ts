import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = join(import.meta.dirname, "bot-sandbox-refresh.sh");
const previewPortsScript = join(import.meta.dirname, "../agent-sandbox/agent-sandbox-preview-ports.sh");

const stubs = {
  docker: `#!/bin/sh
case "$1" in
  ps) printf 'agent-sandbox-sandbox-bot-elma-h1-2 old\\nagent-sandbox-sandbox-bot-ghost-h1-2 old\\n' ;;
  stop) shift; echo "$@" >>"$LOG/stops" ;;
esac
`,
  orca: `#!/bin/sh
case "$1 $2" in
  "worktree ps") printf '{"result":{"worktrees":[{"path":"%s/elma","status":"idle","agents":[]},{"path":"%s/ghost","status":"idle","agents":[]}]}}' "$BOTS" "$BOTS" ;;
  "bot list") echo '{"result":{"bots":[{"name":"Elma"},{"name":"Kanna"}]}}' ;;
  "orchestration send") shift 2; printf '%s\\n' "$@" >"$LOG/send" ;;
esac
`,
  ip: "#!/bin/sh\necho '1.1.1.1 via 192.0.2.1 dev eth0 src 192.0.2.10 uid 1000'\n",
  "preview-ports": '#!/bin/sh\nexec bash "$PREVIEW_PORTS_SCRIPT" "$@"\n',
};

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bot-sandbox-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const log = join(root, "log");
  const bots = join(root, "bots");
  const previewPorts = join(bin, "preview-ports");

  await mkdir(bin);
  await mkdir(log);
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), body, { mode: 0o755 });
  }

  const env = {
    ...process.env,
    PATH: [bin, process.env["PATH"]].filter(Boolean).join(delimiter),
    LOG: log,
    BOTS: bots,
    ORCA_CLI_COMMAND: join(bin, "orca"),
    BOT_SANDBOX_REFRESH_BOTS: bots,
    BOT_SANDBOX_REFRESH_PORT_WAIT: "0.01",
    AGENT_SANDBOX_IMAGE_REF: "new",
    AGENT_SANDBOX_PREVIEW_PORTS_TOOL: previewPorts,
    AGENT_SANDBOX_PREVIEW_STATE: join(root, "state"),
    AGENT_SANDBOX_PREVIEW_BASE: "47600",
    PREVIEW_PORTS_SCRIPT: previewPortsScript,
  };
  const { stdout } = await run(previewPorts, ["bot:elma"], { env, timeout: 30_000, killSignal: "SIGKILL" });
  const base = Number(stdout.trim());
  assert.ok(Number.isInteger(base) && base > 0 && base + 4 <= 65_535, stdout);
  return { base, env, log };
}

async function refresh({ env, log }: Awaited<ReturnType<typeof createFixture>>) {
  const { stdout } = await run("bash", ["-euo", "pipefail", script], { env, timeout: 30_000, killSignal: "SIGKILL" });
  const send = await readFile(join(log, "send"), "utf8");
  return { stdout, send: send.replace(/\n$/, "").split("\n") };
}

function notificationBody(send: readonly string[]): string {
  assert.deepEqual(send.slice(0, 6), ["--to", "bot:Elma", "--type", "status", "--subject", "Sandbox restarted"]);
  const bodyIndex = send.indexOf("--body");
  assert.ok(bodyIndex >= 0, "Missing --body in the Orca notification");
  return send.slice(bodyIndex + 1).join("\n");
}

test("a free block names the bot's five preview URLs", async (t) => {
  const fixture = await createFixture(t);
  const { stdout, send } = await refresh(fixture);
  assert.match(stdout, /notified elma/);
  assert.match(stdout, /notify ghost skipped/);
  const body = notificationBody(send);
  assert.match(body, /\/tmp are gone/);
  for (let offset = 0; offset < 5; offset++) {
    const url = `AGENT_PREVIEW_URL_${8080 + offset}: http://192.0.2.10:${fixture.base + offset}`;
    assert.ok(body.includes(url), `Missing ${url} in notification:\n${body}`);
  }
});

test("a held middle port defers to the session's preview URLs", async (t) => {
  const fixture = await createFixture(t);
  const held = createServer();
  t.after(() => held[Symbol.asyncDispose]());
  await once(held.listen(fixture.base + 2, "127.0.0.1"), "listening");

  const { stdout, send } = await refresh(fixture);
  assert.match(stdout, /notified elma/);
  const body = notificationBody(send);
  assert.match(body, /\/tmp are gone/);
  assert.match(body, /use AGENT_PREVIEW_URL_\* there/);
  assert.ok(!body.includes(`:${fixture.base}`), body);
});
