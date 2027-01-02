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
const program = process.env["BOT_SANDBOX_REFRESH"];
assert.ok(program, "BOT_SANDBOX_REFRESH must name the program to test");
const previewPortsScript = join(import.meta.dirname, "../agent-sandbox/agent-sandbox-preview-ports.sh");
const entrypointScript = join(import.meta.dirname, "../agent-sandbox/entrypoint.sh");

const stubs = {
  docker: `#!/bin/sh
case "$1" in
  ps) [ ! -f "$FIXTURE/ps-fails" ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
    printf 'agent-sandbox-sandbox-bot-elma-h1-2 old\\nagent-sandbox-sandbox-bot-ghost-h1-2 old\\n' ;;
  inspect) [ -f "$FIXTURE/top/$4" ] && echo 100 ;;
  top) [ -f "$FIXTURE/top/$2" ] && { echo 'PID PPID COMMAND COMMAND'; cat "$FIXTURE/top/$2"; [ ! -f "$FIXTURE/top-fails" ]; } ;;
  stop) shift; echo "$@" >>"$LOG/stops" ;;
esac
`,
  orca: `#!/bin/sh
case "$1 $2" in
  "worktree ps") printf '{"ok":true,"result":{"worktrees":[{"path":"%s/elma","status":"idle","agents":[]},{"path":"%s/ghost","status":"idle","agents":[]}]}}' "$BOTS" "$BOTS" ;;
  "bot list") echo '{"ok":true,"result":{"bots":[{"name":"Elma"},{"name":"Kanna"}]}}' ;;
  "orchestration worker-list") if [ -f "$FIXTURE/workers.json" ]; then cat "$FIXTURE/workers.json"; else echo '{"ok":true,"result":{"workers":[]}}'; fi ;;
  "orchestration send")
    if [ -f "$FIXTURE/send-fails" ]; then echo '{"ok":false,"error":{"code":"bot_ask_waiting","message":"Kanna is waiting on your answer,\\nso nothing was sent."}}'; exit 1; fi
    shift 2; printf '%s\\n' "$@" >"$LOG/send"
    echo '{"ok":true,"result":{}}' ;;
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
  await setSockets(root, []);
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
    BOT_SANDBOX_REFRESH_PROC: join(root, "proc"),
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

const playwrightMcp =
  "/nix/store/709kghqbswlhrfshjmrh9sn566gjbwdd-nodejs-24.22.1/bin/node " +
  "/nix/store/i5xkpkvsj3s2j4wdhzilsy20mi8kqgic-playwright-mcp-0.0.69/lib/node_modules/cli.js";
const node = "/nix/store/709kghqbswlhrfshjmrh9sn566gjbwdd-nodejs-24.22.1/bin/node";
const lazyMcp = (server: string, command: string) =>
  `/nix/store/z4c1hvd7m0q6x9s2jnkb5r8wfpla3yig-mcp-lazy-1.0.0/bin/mcp-lazy ` +
  `--manifest /nix/store/ra0jr47irlrbnpmjwglkvlp8s1p2bijy-${server}-lazy/share/mcp-lazy/${server}.json -- ${command}`;
const nodeLazyMcp = (server: string, command: string) =>
  `${node} /nix/store/yxjn755qcybdgzc11d300jsm4bpmg61i-mcp-lazy/lib/mcp-lazy.mjs ` +
  `--manifest /nix/store/ra0jr47irlrbnpmjwglkvlp8s1p2bijy-${server}-lazy/share/mcp-lazy/${server}.json -- ${command}`;
const reaCommand = "/nix/store/s473m1qi0qyxw6q1bi5dx27676v01q3w-rea-7.1.0/bin/rea mcp";
const reaServer = `${node} /nix/store/s473m1qi0qyxw6q1bi5dx27676v01q3w-rea-7.1.0/lib/node_modules/rea-agents/scripts/rea.mjs mcp`;
const scultaServer = "/nix/store/c226zlnjwgd41hmjljkpfa5rfiz6jpar-sculta-0.4.6-unstable-2026-12-12/bin/sculta-mcp";
const boostServer = "/nix/store/m3x9d0jv7c5s1kzq8hbn4rwf6gla2pyi-php-with-extensions-8.5.2/bin/php artisan boost:mcp";
const doryProxy = "socat TCP-LISTEN:8744,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/dory2/http.sock";
const idleSandbox = [
  "100 50 docker-init /sbin/docker-init -- agent-sandbox-entrypoint claude",
  "101 100 .claude-wrapped claude --plugin-dir x",
  "102 101 socat socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-egress/proxy.sock",
  "109 102 socat socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-egress/proxy.sock",
  "113 101 socat socat TCP-LISTEN:8742,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/basalt-a3b-bridge/http.sock",
  `118 101 socat ${doryProxy}`,
  "110 101 socat socat UNIX-LISTEN:/run/agent-ingress/8080.sock,fork,mode=600 TCP:127.0.0.1:8080",
  "111 101 socat socat TCP-LISTEN:20475,bind=127.0.0.1,fork,reuseaddr TCP:127.0.0.1:8080",
  "103 101 pipewire pipewire",
  "104 101 wireplumber wireplumber --profile sandbox",
  `105 101 MainThread ${playwrightMcp}`,
  "106 105 chromium /nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-chromium-140/bin/chromium --headless",
  "112 106 chrome_crashpad chrome_crashpad_handler",
  "107 101 filmcraft-cli /nix/store/66xzwbavyic3975kmcrac25xmzdj55gd-filmcraft-0.20.1/bin/filmcraft-cli mcp",
  "108 101 .arxiv-mcp-serv /nix/store/kp6p38x6zb21n7gdlnp9nsm2aagq7sg2-python3-3.13.17/bin/python3.13 " +
    "/nix/store/acsapylnkpwpy3ydkjqrcd609g0y13zv-arxiv-mcp-server-0.8.2/bin/.arxiv-mcp-server-wrapped --storage-path x",
  "114 101 r2mcp /nix/store/q6iji3qhjp90jhq9lrfasjrfk7zw05sa-r2mcp-1.9.0/bin/r2mcp",
  `115 101 MainThread ${nodeLazyMcp("rea-mcp", reaCommand)}`,
  `116 115 MainThread ${reaServer}`,
  `117 101 MainThread ${nodeLazyMcp("ghidra-mcp", "/nix/store/cb9w47fl0sh7qhfd1dfiix5md90hgj0i-pyghidra-mcp-0.3.0/bin/ghidra-mcp")}`,
  `200 101 mcp-lazy ${lazyMcp("ghidra-mcp", "/nix/store/cb9w47fl0sh7qhfd1dfiix5md90hgj0i-pyghidra-mcp-0.3.0/bin/ghidra-mcp")}`,
  `201 101 mcp-lazy ${lazyMcp("rea-mcp", reaCommand)}`,
  `202 201 MainThread ${reaServer}`,
  `203 101 mcp-lazy ${lazyMcp("playwright-mcp", "/nix/store/1c1lhqz2zfa2dvkz2f0f3aqkqs5d2v6m-agent-sandbox-playwright-mcp/bin/agent-sandbox-playwright-mcp")}`,
  `204 203 MainThread ${playwrightMcp}`,
  "205 204 .chrome-wrapped /nix/store/cpvylaab8pqfyrfs4b18h44swfxshsns-playwright-browsers/chromium-1248/chrome-linux64/chrome --headless",
  `206 101 mcp-lazy ${lazyMcp("sculta-mcp", scultaServer)}`,
  `208 101 mcp-lazy ${lazyMcp("rootcause-mcp", "/nix/store/29mrrs8w07fmp1pvc8y4jzssx2qs4l7c-rootcause-0.1.0-unstable-2026-12-10/bin/rootcause mcp")}`,
  `210 101 MainThread ${node} -- /nix/store/sy3dzc9kyyla9iswhrsycb34mf57x6jp-agent-sandbox-node-0.1.0/lib/agent-sandbox/dist/mcp-lazy-http.js ` +
    "--name unreal-mcp --url http://127.0.0.1:8000/mcp",
  "120 100 dbus-daemon dbus-daemon --session",
  `211 101 mcp-lazy ${lazyMcp("nixos-mcp", "/nix/store/w2k7d9jv1c5s0xzq8hbn4rmf6gla3pyi-mcp-nixos-3.0.2/bin/mcp-nixos")}`,
  "212 211 .mcp-nixos-wrap /nix/store/kp6p38x6zb21n7gdlnp9nsm2aagq7sg2-python3-3.13.17/bin/python3.13 " +
    "/nix/store/w2k7d9jv1c5s0xzq8hbn4rmf6gla3pyi-mcp-nixos-3.0.2/bin/.mcp-nixos-wrapped",
  "130 100 sway sway",
  "213 101 mcp-lazy /nix/store/z4c1hvd7m0q6x9s2jnkb5r8wfpla3yig-mcp-lazy-1.0.0/bin/mcp-lazy --manifest " +
    `/nix/store/d8f1kq6zbn3m0s7xv2jw9cr5hgla4pyi-laravel-boost-lazy/share/mcp-lazy/laravel-boost.json -- ${boostServer}`,
  `214 213 .php-wrapped ${boostServer}`,
  "131 130 .swaybg-wrapped swaybg -o HEADLESS-1",
  "132 100 wayvnc wayvnc 0.0.0.0 5900",
  "140 100 sway sway --config /etc/sway/nested",
  "141 140 agent-sandbox-n bash agent-sandbox-nested-hyprland",
  "142 141 .Hyprland-wrapp Hyprland --config hyprland.lua",
  "143 142 Xwayland Xwayland :1 -rootless",
  "144 141 wayvnc wayvnc 0.0.0.0 5901",
];
const codexSandbox = [
  "100 50 docker-init /sbin/docker-init -- agent-sandbox-entrypoint codex",
  "101 100 codex bash codex",
  "102 101 .codex-wrapped codex resume",
  "103 102 codex-code-mode /nix/store/2vxifv3ljvk942xzmlbxzzj3bm0gwcpp-codex-0.171.0/bin/codex-code-mode-host --listen grpc+stdio://",
  "104 101 socat socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/agent-egress/proxy.sock",
];
const backgroundJob = ["150 101 zsh zsh -c npm run dev", "151 150 node node server.js"];

function processes(...extra: string[][]): string {
  return [...idleSandbox, ...extra.flat()].join("\n") + "\n";
}

async function setProcesses(root: string, ...extra: string[][]) {
  await writeFile(join(root, "top", "agent-sandbox-sandbox-bot-elma-h1-2"), processes(...extra));
}

async function setCodexProcesses(root: string, ...extra: string[][]) {
  await writeFile(join(root, "top", "agent-sandbox-sandbox-bot-elma-h1-2"), [...codexSandbox, ...extra.flat()].join("\n") + "\n");
}

const tcpHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";

async function setSockets(root: string, tcp: string[], tcp6: string[] = []) {
  const net = join(root, "proc", "100", "net");
  await mkdir(net, { recursive: true });
  await writeFile(join(net, "tcp"), tcpHeader + tcp.join("\n") + "\n");
  await writeFile(join(net, "tcp6"), tcpHeader + tcp6.join("\n") + "\n");
}

async function refresh({ env, log }: Awaited<ReturnType<typeof createFixture>>) {
  const { stdout } = await run(program, ["--yes"], { env, timeout: 30_000, killSignal: "SIGKILL" });
  const send = await readFile(join(log, "send"), "utf8").catch(() => "");
  return { stdout, send: send.replace(/\n$/, "").split("\n") };
}

function notificationBody(send: readonly string[]): string {
  assert.deepEqual(send.slice(0, 6), ["--to", "bot:Elma", "--type", "note", "--subject", "Sandbox restarted"]);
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
  ["a background job", backgroundJob, /keeping elma's notice \(a background job or server \(zsh\)\)/],
  ["an exec-replaced shell", ["150 101 node node server.js"], /keeping elma's notice \(a background job or server \(node\)\)/],
  ["a detached server", ["160 100 python3 python3 -m http.server"], /keeping elma's notice \(a detached process \(python3\)\)/],
  ["an app on the display", ["170 130 chromium chromium"], /keeping elma's notice \(an app on its display \(chromium\)\)/],
  ["an app under nested Hyprland", ["171 142 chromium chromium"], /keeping elma's notice \(an app on its display \(chromium\)\)/],
  ["another session in the container", ["180 999 sshd sshd -i"], /keeping elma's notice \(another session \(sshd\)\)/],
  ["a user-started socat proxy", ["195 101 socat socat TCP-LISTEN:9000,fork TCP:example.org:80"], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a socat posing as an ingress forward to another port", ["195 101 socat socat UNIX-LISTEN:/run/agent-ingress/8080.sock,fork,mode=600 TCP:127.0.0.1:9000"], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a process under a socat forward", ["196 102 node node server.js"], /keeping elma's notice \(a background job or server \(node\)\)/],
  ["a process under an MCP server", ["197 107 python3 python3 -m http.server"], /keeping elma's notice \(a background job or server \(python3\)\)/],
  ["a non-browser under the Playwright MCP", ["198 105 node node server.js"], /keeping elma's notice \(a background job or server \(node\)\)/],
  ["an MCP name with another invocation", ["199 101 filmcraft-cli /tmp/filmcraft-cli serve"], /keeping elma's notice \(a background job or server \(filmcraft-cli\)\)/],
  ["an sccache server that is compiling", ["60 100 sccache /nix/store/3f9dx2fh65r95i8cwrr1qqsjnqbbgf9w-sccache-0.15.0/bin/sccache", "61 60 rustc rustc --crate-name x"], /keeping elma's notice \(a detached process \(sccache\)\)/],
  ["a detached sccache with another invocation", ["60 100 sccache /tmp/sccache --serve"], /keeping elma's notice \(a detached process \(sccache\)\)/],
  ["a user-started socat to the Basalt bridge on another port", ["195 101 socat socat TCP-LISTEN:9742,fork UNIX-CONNECT:/run/basalt-a3b-bridge/http.sock"], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a Dory proxy on another port", [`195 101 socat ${doryProxy.replace(":8744", ":9744")}`], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a proxy on Dory's port with another socket", [`195 101 socat ${doryProxy.replace("/run/dory2/http.sock", "/tmp/user.sock")}`], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a Dory proxy with unexpected arguments", [`195 101 socat ${doryProxy} -d`], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a detached Dory proxy", [`195 100 socat ${doryProxy}`], /keeping elma's notice \(a detached process \(socat\)\)/],
  ["a user job running the Dory proxy", ["195 101 zsh zsh -c user-job", `196 195 socat ${doryProxy}`], /keeping elma's notice \(a background job or server \(zsh\)\)/],
  ["a Dory proxy fork serving a connection", [`195 118 socat ${doryProxy}`], /keeping elma's notice \(a background job or server \(socat\)\)/],
  ["a user process under the Dory proxy", ["195 118 node node server.js"], /keeping elma's notice \(a background job or server \(node\)\)/],
  ["an r2mcp with another invocation", ["195 101 r2mcp /tmp/r2mcp --listen 9000"], /keeping elma's notice \(a background job or server \(r2mcp\)\)/],
  ["a process under a started lazy MCP server", ["195 116 java java -jar ghidra.jar"], /keeping elma's notice \(a background job or server \(java\)\)/],
  ["an unknown server under mcp-lazy", ["195 117 MainThread node /tmp/server.js"], /keeping elma's notice \(a background job or server \(MainThread\)\)/],
  ["mcp-lazy wrapping a script outside the store", [`195 101 MainThread ${nodeLazyMcp("x", "/tmp/server.sh")}`], /keeping elma's notice \(a background job or server \(MainThread\)\)/],
  ["an unknown server under the mcp-lazy binary", ["195 200 python3 python3 /tmp/server.py"], /keeping elma's notice \(a background job or server \(python3\)\)/],
  ["the mcp-lazy binary wrapping a script outside the store", [`195 101 mcp-lazy ${lazyMcp("x", "/tmp/server.sh")}`], /keeping elma's notice \(a background job or server \(mcp-lazy\)\)/],
  ["an mcp-lazy outside the store", ["195 101 mcp-lazy /tmp/mcp-lazy --manifest /tmp/x.json -- /tmp/server.sh"], /keeping elma's notice \(a background job or server \(mcp-lazy\)\)/],
  ["a Boost tool's own PHP", ["195 214 .php-wrapped /nix/store/m3x9d0jv7c5s1kzq8hbn4rwf6gla2pyi-php-with-extensions-8.5.2/bin/php artisan boost:execute-tool"], /keeping elma's notice \(a background job or server \(\.php-wrapped\)\)/],
  ["a started Sculta, which may hold a model", [`207 206 sculta-mcp ${scultaServer}`], /keeping elma's notice \(a background job or server \(sculta-mcp\)\)/],
  ["a started RootCause, which may hold a world", ["209 208 .rootcause-wrap /nix/store/29mrrs8w07fmp1pvc8y4jzssx2qs4l7c-rootcause-0.1.0-unstable-2026-12-10/bin/rootcause mcp"], /keeping elma's notice \(a background job or server \(\.rootcause-wrap\)\)/],
  ["a started sign-up browser", [`195 200 MainThread node /nix/store/gmk5gqbmn6vrzl7sccbp8yn8rbn51y3v-lock-proxy.mjs /home/x/.lock`], /keeping elma's notice \(a background job or server \(MainThread\)\)/],
  ["an unknown node under an MCP-like name", ["190 101 MainThread node /tmp/server.js"], /keeping elma's notice \(a background job or server \(MainThread\)\)/],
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
  const { stdout } = await run(program, ["--dry-run"], {
    env: fixture.env,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  assert.match(stdout, /would restart elma \(agent-sandbox-sandbox-bot-elma-h1-2; nothing to lose, no mail\)/);
  assert.match(stdout, /would restart ghost \(agent-sandbox-sandbox-bot-ghost-h1-2; a background job or server \(zsh\)\)/);
  await assert.rejects(readFile(join(fixture.log, "stops")), { code: "ENOENT" });
});

test("an idle Codex sandbox restarts without waking the bot", async (t) => {
  const fixture = await createFixture(t);
  await setCodexProcesses(fixture.root);
  const { stdout, send } = await refresh(fixture);
  assert.match(stdout, /notify elma skipped \(nothing running to lose\)/);
  assert.deepEqual(send, [""]);
});

const codexDaemon = "/home/jesse/.codex/packages/app-server-daemon/releases/0.177.3-x86_64-unknown-linux-musl/bin";
const codexDaemons = [
  `90 100 codex ${codexDaemon}/codex app-server --listen unix:// --analytics`,
  `91 90 codex-code-mode ${codexDaemon}/codex-code-mode-host --listen grpc+stdio://`,
  `92 100 codex ${codexDaemon}/codex app-server daemon pid-update-loop`,
];

test("Codex's own app-server daemon and update loop don't hold an idle sandbox", async (t) => {
  const fixture = await createFixture(t);
  await setCodexProcesses(fixture.root, codexDaemons);
  const { stdout, send } = await refresh(fixture);
  assert.match(stdout, /notify elma skipped \(nothing running to lose\)/);
  assert.deepEqual(send, [""]);
});

for (const [what, extra, reason] of [
  ["a job under Codex's daemon", [...codexDaemons, "93 90 bash bash -c cargo build"], /a background job or server \(bash\)/],
  ["a daemon-named process outside Codex's staged package", ["90 100 codex /tmp/codex app-server --listen unix://"], /a detached process \(codex\)/],
  ["Codex's daemon with another invocation", [`90 100 codex ${codexDaemon}/codex exec rm -rf x`], /a detached process \(codex\)/],
] as const) {
  test(`${what} still gets the notice`, async (t) => {
    const fixture = await createFixture(t);
    await setCodexProcesses(fixture.root, [...extra]);
    const { stdout } = await refresh(fixture);
    assert.match(stdout, new RegExp(`keeping elma's notice \\(${reason.source}`));
    assert.match(stdout, /notified elma/);
  });
}

for (const [what, extra] of [
  ["a non-shell server child under Codex", ["110 101 node node server.js"]],
  ["a server under the Codex runtime wrapper", ["110 102 node node server.js"]],
  ["an exec-replaced shell under the Codex runtime", ["110 102 pnpm pnpm dev"]],
  ["a code-mode name with another invocation", ["110 102 codex-code-mode /tmp/codex-code-mode-host --listen grpc://0.0.0.0:9000"]],
] as const) {
  test(`${what} still gets the notice`, async (t) => {
    const fixture = await createFixture(t);
    await setCodexProcesses(fixture.root, [...extra]);
    const { stdout } = await refresh(fixture);
    assert.match(stdout, /keeping elma's notice \(a background job or server/);
    assert.match(stdout, /notified elma/);
  });
}

test("a server on a preview port still gets the notice", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root);
  await setSockets(
    fixture.root,
    ["   0: 0100007F:0C38 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1"],
    ["   0: 00000000000000000000000000000000:1F92 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2"],
  );
  const { stdout } = await refresh(fixture);
  assert.match(stdout, /keeping elma's notice \(a server on preview port 8082\)/);
  assert.match(stdout, /notified elma/);
});

test("connections to preview ports are not servers", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root);
  await setSockets(fixture.root, [
    "   0: 0100007F:1F90 0100007F:A000 01 00000000:00000000 00:00000000 00000000  1000        0 1",
    "   1: 0100007F:0C38 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2",
  ]);
  const { stdout } = await refresh(fixture);
  assert.match(stdout, /notify elma skipped \(nothing running to lose\)/);
});

test("a failing docker top with a plausible partial list still gets the notice", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root);
  await writeFile(join(fixture.root, "top-fails"), "");
  const { stdout } = await refresh(fixture);
  assert.match(stdout, /keeping elma's notice \(cannot list its processes\)/);
  assert.match(stdout, /notified elma/);
});

for (const table of ["tcp", "tcp6"]) {
  test(`an unreadable ${table} table still gets the notice`, async (t) => {
    const fixture = await createFixture(t);
    await setProcesses(fixture.root);
    await rm(join(fixture.root, "proc", "100", "net", table));
    const { stdout } = await refresh(fixture);
    assert.match(stdout, new RegExp(`keeping elma's notice \\(cannot read ${table}\\)`));
    assert.match(stdout, /notified elma/);
  });
}

test("a refused note logs Orca's error and moves on", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(join(fixture.root, "send-fails"), "");
  const { stdout } = await refresh(fixture);
  assert.match(
    stdout,
    /notify elma failed \(orca orchestration send: Kanna is waiting on your answer, so nothing was sent\.\)/,
  );
  assert.match(stdout, /notify ghost skipped/);
  assert.deepEqual((await readFile(join(fixture.log, "stops"), "utf8")).trim().split("\n").length, 2);
});

async function failure({ env }: Awaited<ReturnType<typeof createFixture>>, args: string[]) {
  const error = await run(program, args, { env, timeout: 30_000, killSignal: "SIGKILL" }).then(
    () => assert.fail(`${args.join(" ")} succeeded`),
    (reason: { code: number; stderr: string }) => reason,
  );
  return { code: error.code, stderr: error.stderr };
}

test("a Docker that can't list the sandboxes fails the run", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(join(fixture.root, "ps-fails"), "");
  const { code, stderr } = await failure(fixture, ["--yes"]);
  assert.equal(code, 1);
  assert.match(stderr, /Cannot connect to the Docker daemon/);
});

test("only --dry-run or --yes alone runs", async (t) => {
  const fixture = await createFixture(t);
  for (const args of [[], ["--dry-run", "--yes"], ["--yes", "extra"], ["--force"]]) {
    const { code } = await failure(fixture, args);
    assert.equal(code, 2, args.join(" "));
  }
  await assert.rejects(readFile(join(fixture.log, "stops")), { code: "ENOENT" });
});

test("an idle sccache server left by a build restarts without waking the bot", async (t) => {
  const fixture = await createFixture(t);
  await setProcesses(fixture.root, ["60 100 sccache /nix/store/3f9dx2fh65r95i8cwrr1qqsjnqbbgf9w-sccache-0.15.0/bin/sccache"]);
  const { stdout, send } = await refresh(fixture);
  assert.match(stdout, /notify elma skipped \(nothing running to lose\)/);
  assert.deepEqual(send, [""]);
});

test("every fixed socat the entrypoint starts counts as the sandbox's own", async () => {
  const entrypoint = await readFile(entrypointScript, "utf8");
  const fixed = entrypoint
    .split("\n")
    .map((line) => line.trim().replace(/\s*\\$/, "").replace(/\s*&$/, ""))
    .filter((line) => line.startsWith("socat TCP-LISTEN:") && !line.includes("$"));
  assert.ok(fixed.length >= 2, `Found too few fixed socat lines in the entrypoint: ${fixed.join(", ")}`);
  const known = idleSandbox.map((line) => line.split(" ").slice(3).join(" "));
  for (const line of fixed) {
    assert.ok(known.includes(line), `The idle fixture lacks the entrypoint's ${line}`);
  }
});
