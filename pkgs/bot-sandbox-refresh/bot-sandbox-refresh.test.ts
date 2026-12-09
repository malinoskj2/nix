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
  inspect) [ -f "$FIXTURE/top/$4" ] && echo 100 ;;
  top) [ -f "$FIXTURE/top/$2" ] && { echo 'PID PPID CMD'; cat "$FIXTURE/top/$2"; } ;;
  stop) shift; echo "$@" >>"$LOG/stops" ;;
esac
`,
  orca: `#!/bin/sh
case "$1 $2" in
  "worktree ps") printf '{"result":{"worktrees":[{"path":"%s/elma","status":"idle","agents":[]},{"path":"%s/ghost","status":"idle","agents":[]}]}}' "$BOTS" "$BOTS" ;;
  "bot list") echo '{"result":{"bots":[{"name":"Elma"},{"name":"Kanna"}]}}' ;;
  "orchestration worker-list") if [ -f "$FIXTURE/workers.json" ]; then cat "$FIXTURE/workers.json"; else echo '{"ok":true,"result":{"workers":[]}}'; fi ;;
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
  await mkdir(join(root, "top"));
  await writeFile(join(root, "top", "agent-sandbox-sandbox-bot-elma-h1-2"), processes(backgroundJob));
  await writeFile(join(root, "top", "agent-sandbox-sandbox-bot-ghost-h1-2"), processes(backgroundJob));
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), body, { mode: 0o755 });
  }

  const env = {
    ...process.env,
    PATH: [bin, process.env["PATH"]].filter(Boolean).join(delimiter),
    LOG: log,
    FIXTURE: root,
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
  return { base, env, log, root };
}

const idleSandbox = [
  "100 50 docker-init",
  "101 100 .claude-wrapped",
  "102 101 socat",
  "103 101 pipewire",
  "104 101 wireplumber",
  "105 101 node",
  "106 105 chromium",
  "107 101 filmcraft-cli",
  "120 100 dbus-daemon",
  "130 100 sway",
  "131 130 .swaybg-wrapped",
  "132 100 wayvnc",
  "133 100 novnc",
  "134 133 .websockify-wra",
  "135 133 sleep",
  "140 100 sway",
  "141 140 agent-sandbox-n",
  "142 141 .Hyprland-wrapp",
  "143 142 Xwayland",
];
const backgroundJob = ["150 101 zsh", "151 150 node"];

function processes(...extra: string[][]): string {
  return [...idleSandbox, ...extra.flat()].join("\n") + "\n";
}

async function setProcesses(root: string, ...extra: string[][]) {
  await writeFile(join(root, "top", "agent-sandbox-sandbox-bot-elma-h1-2"), processes(...extra));
}

async function refresh({ env, log }: Awaited<ReturnType<typeof createFixture>>) {
  const { stdout } = await run("bash", ["-euo", "pipefail", script], { env, timeout: 30_000, killSignal: "SIGKILL" });
  const send = await readFile(join(log, "send"), "utf8").catch(() => "");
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

test("an idle sandbox restarts without waking the bot", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root);
  const { stdout, send } = await refresh(fixture);
  assert.match(stdout, /restarted elma/);
  assert.match(stdout, /notify elma skipped \(nothing running to lose\)/);
  assert.deepEqual(send, [""]);
  assert.match(await readFile(join(fixture.log, "stops"), "utf8"), /bot-elma/);
});

for (const [what, extra, reason] of [
  ["a background job", backgroundJob, /keeping elma's notice \(a background job\)/],
  ["a detached server", ["160 100 python3"], /keeping elma's notice \(a detached process \(python3\)\)/],
  ["an app on the display", ["170 130 chromium"], /keeping elma's notice \(an app on its display \(chromium\)\)/],
  ["another session in the container", ["180 999 sshd"], /keeping elma's notice \(another session \(sshd\)\)/],
] as const) {
  test(`${what} still gets the notice`, async (t) => {
    const fixture = await createFixture(t);
    await setProcesses(fixture.root, [...extra]);
    const { stdout, send } = await refresh(fixture);
    assert.match(stdout, reason);
    assert.match(stdout, /notified elma/);
    assert.match(notificationBody(send), /\/tmp are gone/);
  });
}

test("an active worker in the bot's home still gets the notice", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root);
  const workspace = `uuid::${fixture.env.BOTS}/elma/sub`;
  await writeFile(join(fixture.root, "workers.json"), JSON.stringify({ ok: true, result: { workers: [{ workspace }] } }));
  const { stdout } = await refresh(fixture);
  assert.match(stdout, /keeping elma's notice \(an active worker\)/);
  assert.match(stdout, /notified elma/);
});

test("a sandbox it can't inspect still gets the notice", async (t) => {
  const fixture = await createFixture(t);
  await rm(join(fixture.root, "top", "agent-sandbox-sandbox-bot-elma-h1-2"));
  const { stdout } = await refresh(fixture);
  assert.match(stdout, /keeping elma's notice \(cannot inspect the container\)/);
  assert.match(stdout, /notified elma/);
});

test("a dry run names what a restart would cost", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root);
  const { stdout } = await run("bash", ["-euo", "pipefail", script, "--dry-run"], {
    env: fixture.env,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  assert.match(stdout, /would restart elma \(agent-sandbox-sandbox-bot-elma-h1-2; nothing to lose, no mail\)/);
  assert.match(stdout, /would restart ghost \(agent-sandbox-sandbox-bot-ghost-h1-2; a background job\)/);
});
