import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { rewriteRequest, transcriptRoots, translateTranscript } from "../dist/hook-request.js";
import { peerPid } from "../dist/linux-bindings.js";
import { launch, nodeProgram, readAll, socket, temporary } from "./fixtures.mjs";

const homes = {
  codexContainer: "/home/test/.codex",
  codexHost: "/private/home/.codex",
  geminiContainer: "/home/test/.gemini",
  geminiHost: "/private/home/.gemini",
  grokHost: "/private/home/.grok",
};
const roots = transcriptRoots(homes);
const root = roots.get("/hook/codex");
const sourcePath = homes.codexContainer + "/sessions/2026/rollout-test.jsonl";
const targetPath = homes.codexHost + "/sessions/2026/rollout-test.jsonl";
const payload = { transcript_path: sourcePath, prompt: "keep café unchanged" };
const body = Buffer.from(JSON.stringify(payload));
const jsonType = "application/json";
const formType = "application/x-www-form-urlencoded";

test("reads the connecting Unix peer PID from the kernel", async (t) => {
  const path = join(await temporary(t), "hook.sock");
  const listener = createServer();
  t.after(() => listener.close());
  listener.listen(path);
  await once(listener, "listening");
  const accepted = once(listener, "connection");
  const client = await socket(path);
  const [server] = await accepted;
  try {
    assert.equal(peerPid(server), process.pid);
  } finally {
    client.destroy();
    server.destroy();
  }
});

test("maps only mounted transcript paths independent of existence", async () => {
  assert.deepEqual(JSON.parse(await translateTranscript(body, jsonType, root)), {
    ...payload,
    transcript_path: targetPath,
  });
  assert.equal(await translateTranscript(body, jsonType, { ...root, host: root.container }), body);
  for (const unchanged of [
    "not json",
    "null",
    "[]",
    "{}",
    '{"transcript_path":null}',
    ...[
      "/another/account/file",
      "/home/test/.codex/sessions-other/file",
      "/home/test/.codex/sessions/../config.toml",
      "relative/file.jsonl",
    ].map((path) => JSON.stringify({ transcript_path: path })),
  ]) {
    const input = Buffer.from(unchanged);
    assert.equal(await translateTranscript(input, jsonType, root), input);
  }
});

test("form mapping retains metadata and handles agent process IDs", async () => {
  const input = new URLSearchParams({
    paneKey: "pane+one",
    payload: JSON.stringify(payload),
    empty: "",
    agentProcess: '{"pid":7,"startTime":"x"}',
  });
  const form = Buffer.from(input.toString());
  const translated = new URLSearchParams(
    (
      await translateTranscript(form, formType, root, {
        peer: 99,
        lookup: (peer, pid) => (peer === 99 && pid === 7 ? 4242 : undefined),
      })
    ).toString(),
  );
  assert.equal(translated.get("paneKey"), "pane+one");
  assert.equal(translated.get("empty"), "");
  assert.deepEqual(JSON.parse(translated.get("payload")), { ...payload, transcript_path: targetPath });
  assert.deepEqual(JSON.parse(translated.get("agentProcess")), { pid: 4242, startTime: "x" });
  assert.equal(
    new URLSearchParams((await translateTranscript(form, formType, root, { peer: 0 })).toString()).get(
      "agentProcess",
    ),
    "",
  );
  const agy = roots.get("/hook/antigravity");
  const agyForm = new URLSearchParams({ payload: '{"transcriptPath":"/home/test/.gemini/deep/transcript"}' });
  assert.equal(
    JSON.parse(
      new URLSearchParams(
        (await translateTranscript(Buffer.from(agyForm.toString()), formType, agy)).toString(),
      ).get("payload"),
    ).transcriptPath,
    "/private/home/.gemini/deep/transcript",
  );
});

test("incomplete and oversized hook bodies are refused, unrelated bytes preserved", async () => {
  const options = {
    initialBody: Buffer.from("{}"),
    roots,
    peer: 0,
    read: async () => undefined,
    sendContinue: () => assert.fail("unexpected 100"),
  };
  for (const length of [10, 8 * 1024 * 1024 + 1, -1]) {
    await assert.rejects(
      rewriteRequest({
        ...options,
        head: Buffer.from(`POST /hook/codex HTTP/1.1\r\nContent-Length: ${length}`),
      }),
    );
  }
  const head = Buffer.from("POST /hook/claude HTTP/1.1\r\nContent-Length: 2");
  assert.deepEqual(await rewriteRequest({ ...options, head }), Buffer.from(head + "\r\n\r\n{}"));
});

test("a Grok form gets the sandbox home's folder, whatever folder it names", async () => {
  const body = new URLSearchParams({
    payload: '{"sessionId":"s","transcriptPath":"/etc/passwd","integer":9007199254740993}',
    grokHome: "/home/test/.grok",
  }).toString();
  const head = Buffer.from(
    `POST /hook/grok HTTP/1.1\r\nContent-Type: ${formType}\r\nContent-Length: ${Buffer.byteLength(body)}`,
  );
  const forwarded = await rewriteRequest({
    head,
    initialBody: Buffer.from(body),
    roots,
    peer: 0,
    read: async () => undefined,
    sendContinue: () => assert.fail("unexpected 100"),
  });
  const fields = new URLSearchParams(forwarded.toString().split("\r\n\r\n")[1]);
  assert.equal(fields.get("grokHome"), homes.grokHost);
  assert.match(fields.get("payload"), /"integer":9007199254740993/);
});

const implementation = nodeProgram("hook-proxy");

test("Unix hook forwards a fragmented request, reloads tokens, and returns upstream bytes", async (t) => {
  const directory = await temporary(t);
  const endpoint = join(directory, "endpoint");
  const path = join(directory, "hook.sock");
  const requests = [];
  const upstream = createServer({ allowHalfOpen: true }, (conn) => {
    void readAll(conn).then(
      (bytes) => {
        requests.push(bytes.toString());
        conn.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK");
      },
      () => conn.destroy(),
    );
  });
  t.after(() => upstream.close());
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = upstream.address().port;
  await writeFile(endpoint, "ORCA_AGENT_HOOK_PORT=0\nORCA_AGENT_HOOK_TOKEN=fresh-1\n");
  await chmod(endpoint, 0o600);
  const { child, done } = launch(implementation, [path, endpoint, String(port), ...Object.values(homes)]);
  t.after(async () => {
    child.kill();
    await done;
  });

  const first = await socket(path);
  const response = once(first, "data");
  first.write(
    `POST /hook/codex HTTP/1.1\r\nContent-Type: application/json; charset=utf-8\r\nExpect: 100-continue\r\nContent-Length: ${body.length}\r\nX-Orca-Agent-Hook-Token: stale\r\nX-Orca-Agent-Process: {"pid":7}\r\n\r\n`,
  );
  assert.equal(String((await response)[0]), "HTTP/1.1 100 Continue\r\n\r\n");
  first.write(body.subarray(0, 10));
  first.end(body.subarray(10));
  assert.match(String(await readAll(first)), /\r\n\r\nOK$/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const [head, forwarded] = requests[0].split("\r\n\r\n");
  assert.match(head, /X-Orca-Agent-Process: (?:\r\n|$)/);
  assert.match(head, /X-Orca-Agent-Hook-Token: fresh-1/);
  assert.ok(!head.includes("Expect:"));
  assert.match(head, new RegExp(`Content-Length: ${Buffer.byteLength(forwarded)}$`));
  assert.deepEqual(JSON.parse(forwarded), { ...payload, transcript_path: targetPath });

  await unlink(endpoint);
  const second = await socket(path);
  const request =
    "POST /hook/claude HTTP/1.1\r\nX-Orca-Agent-Hook-Token: unchanged\r\nContent-Length: 2\r\n\r\n{}";
  second.end(request);
  assert.match(String(await readAll(second)), /\r\n\r\nOK$/);
  assert.equal(requests[1], request);
});
test("large integers survive transcript and agent-process rewrites byte for byte", async () => {
  const root = roots.get("/hook/antigravity");
  const raw =
    '{"transcriptPath":"/home/test/.gemini/session.json","event_id":9007199254740993,"nested":[-9007199254740995]}';
  const process = '{"pid":7,"start_time":1700000000000000001}';
  const form = new URLSearchParams({ payload: raw, agentProcess: process });
  for (const [type, input] of [
    [jsonType, raw],
    [formType, form.toString()],
  ]) {
    const initialBody = Buffer.from(input);
    const forwarded = await rewriteRequest({
      head: Buffer.from(
        `POST /hook/antigravity HTTP/1.1\r\nContent-Type: ${type}\r\nContent-Length: ${initialBody.length}\r\nX-Orca-Agent-Process: ${process}`,
      ),
      initialBody,
      roots,
      peer: 9,
      lookup: (peer, pid) => (peer === 9 && pid === 7 ? 42 : undefined),
      async read() {
        return undefined;
      },
      sendContinue() {
        assert.fail("Unexpected interim response");
      },
    });
    const [head, body] = forwarded.toString().split("\r\n\r\n");
    assert.match(head, /"pid":42,"start_time":1700000000000000001/);
    assert.match(head, new RegExp(`Content-Length: ${Buffer.byteLength(body)}$`));
    const fields = new URLSearchParams(body);
    const payload = type === formType ? fields.get("payload") : body;
    assert.match(payload, /"event_id":9007199254740993/);
    assert.match(payload, /-9007199254740995/);
    assert.match(payload, /\/private\/home\/\.gemini\/session\.json/);
    if (type === formType)
      assert.match(fields.get("agentProcess"), /"pid":42,"start_time":1700000000000000001/);
  }
  assert.equal(
    (await translateTranscript(Buffer.from(raw), jsonType, root)).includes("9007199254740993"),
    true,
  );
});

test("live port rotation routes a combined Antigravity form, then returns to the fallback", async (t) => {
  const directory = await temporary(t);
  const endpoint = join(directory, "endpoint");
  const path = join(directory, "hook.sock");
  const calls = [];
  async function listen(label) {
    const listener = createServer({ allowHalfOpen: true }, (conn) => {
      void readAll(conn).then(
        (bytes) => {
          calls.push({ label, request: bytes.toString() });
          conn.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK");
        },
        () => conn.destroy(),
      );
    });
    t.after(() => listener.close());
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    return listener.address().port;
  }
  const fallback = await listen("fallback");
  const rotated = await listen("rotated");
  const { child, done } = launch(implementation, [path, endpoint, String(fallback), ...Object.values(homes)]);
  t.after(async () => {
    child.kill();
    await done;
  });
  const form = new URLSearchParams({
    payload: '{"transcriptPath":"/home/test/.gemini/session.json","integer":9007199254740993}',
    agentProcess: '{"pid":0,"precise":9007199254740993}',
  }).toString();
  const request = `POST /hook/antigravity HTTP/1.1\r\nContent-Type: ${formType}\r\nContent-Length: ${Buffer.byteLength(form)}\r\nX-Orca-Agent-Hook-Token: stale\r\n\r\n${form}`;
  for (const [port, token] of [
    [fallback, "initial"],
    [rotated, "rotated"],
    [null, null],
  ]) {
    if (port !== null)
      await writeFile(endpoint, `ORCA_AGENT_HOOK_PORT=${port}\nORCA_AGENT_HOOK_TOKEN=${token}\n`);
    else await unlink(endpoint);
    const conn = await socket(path);
    conn.end(request);
    assert.match(String(await readAll(conn)), /OK$/);
    const [head, body] = calls.at(-1).request.split("\r\n\r\n");
    assert.ok(head.includes(`X-Orca-Agent-Hook-Token: ${token ?? "stale"}`));
    assert.ok(head.includes(`Content-Length: ${Buffer.byteLength(body)}`));
    const fields = new URLSearchParams(body);
    assert.match(fields.get("payload"), /\/private\/home\/\.gemini\/session\.json/);
    assert.match(fields.get("payload"), /"integer":9007199254740993/);
    assert.equal(fields.get("agentProcess"), "");
  }
  assert.deepEqual(
    calls.map(({ label }) => label),
    ["fallback", "rotated", "fallback"],
  );
});
