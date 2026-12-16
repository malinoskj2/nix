import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { Fal } from "./fal.ts";
import type { Http } from "./fal.ts";
import { Ledger } from "./ledger.ts";
import { caller, object, Refused } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";
import { createListener, listen } from "./socket-server.ts";

const KEY = "test-key-id:test-key-secret";
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ID = "764cabcf-b745-4b3e-ae38-1200304cf45b";
const NOON = Date.parse("2026-12-16T12:00:00Z");

interface Call {
  url: string;
  method: string;
  auth: string | null;
  body: string | null;
}

type Route = (call: Call) => Response | Promise<Response>;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function accepted(id = ID, app = "fal-ai/flux"): Response {
  return json({
    request_id: id,
    status_url: `https://queue.fal.run/${app}/requests/${id}/status`,
    response_url: `https://queue.fal.run/${app}/requests/${id}`,
    cancel_url: `https://queue.fal.run/${app}/requests/${id}/cancel`,
    queue_position: 0,
  });
}

class FakeFal {
  calls: Call[] = [];
  routes = new Map<string, Route>();

  route(method: string, url: string, handler: Route): void {
    this.routes.set(`${method} ${url}`, handler);
  }

  readonly http: Http = async (url, init) => {
    const headers = new Headers(init.headers);
    const body = init.body === undefined || init.body === null ? null
      : typeof init.body === "string" ? init.body : Buffer.from(init.body as Uint8Array).toString("utf8");
    const call = { url, method: init.method ?? "GET", auth: headers.get("authorization"), body };
    this.calls.push(call);
    const handler = this.routes.get(`${call.method} ${url}`);
    if (handler === undefined) return json({ detail: "no route" }, 404);
    return handler(call);
  };

  submits(): Call[] {
    return this.calls.filter((call) => call.method === "POST" && call.url.startsWith("https://queue.fal.run/"));
  }
}

function config(keyFile: string, overrides: JsonObject = {}): Config {
  return parseConfig({
    keyFile,
    endpoints: {
      "fal-ai/flux/schnell": { price: 0.01, unitField: "num_images", maxUnits: 4 },
      "tripo3d/tripo/v2.5/image-to-3d": { price: 0.5 },
      "fal-ai/meshy/v6/image-to-3d": { price: 0.8 },
    },
    limits: { perRequestUsd: 1, perDayUsd: 2, perDayRequests: 5 },
    ...overrides,
  });
}

async function setup(t: TestContext, overrides: JsonObject = {}) {
  const dir = await mkdtemp(join(tmpdir(), "fal-test-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "key");
  await writeFile(keyFile, `${KEY}\n`);
  const fake = new FakeFal();
  const logs: JsonObject[] = [];
  const ledgerPath = join(dir, "ledger.json");
  const ledger = new Ledger(ledgerPath);
  let now = NOON;
  const fal = new Fal(config(keyFile, overrides), ledger, fake.http, (record) => logs.push(record), () => now);
  return { dir, fake, fal, ledger, ledgerPath, logs, keyFile, tick: (ms: number) => { now += ms; } };
}

const who = caller({ cwd: "/w", root: "/w", sandbox: "test", session: "" }, 42);

async function refusal(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof Refused && pattern.test(error.message));
}

test("endpoints off the allowlist never reach fal", async (t) => {
  const { fake, fal } = await setup(t);
  await refusal(fal.submit({ endpoint: "fal-ai/flux-pro/v1.1-ultra", input: { prompt: "x" } }, who), /allowlist/);
  await refusal(fal.submit({ endpoint: "constructor", input: {} }, who), /allowlist/);
  assert.equal(fake.calls.length, 0);
});

test("per-request caps count units and refuse before submitting", async (t) => {
  const { fake, fal } = await setup(t, { limits: { perRequestUsd: 0.03, perDayUsd: 2, perDayRequests: 5 } });
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "x", num_images: 9 } }, who), /num_images must be an integer from 1 to 4/);
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "x", num_images: 1.5 } }, who), /num_images/);
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "x", num_images: 4 } }, who), /per-request cap/);
  assert.equal(fake.submits().length, 0);
});

test("fal's estimate raises the cost, never lowers it", async (t) => {
  const { fake, fal } = await setup(t);
  fake.route("POST", "https://api.fal.ai/v1/models/pricing/estimate", () => json({ items: [{ status: "complete", cost_total: "1.500000000" }] }));
  await refusal(fal.submit({ endpoint: "tripo3d/tripo/v2.5/image-to-3d", input: { image_url: "https://example.com/a.png" } }, who), /\$1\.50, over the \$1\.00 per-request cap/);
  assert.equal(fake.submits().length, 0);
  fake.route("POST", "https://api.fal.ai/v1/models/pricing/estimate", () => json({ items: [{ status: "complete", cost_total: "0.01" }] }));
  fake.route("POST", "https://queue.fal.run/tripo3d/tripo/v2.5/image-to-3d", () => accepted(ID, "tripo3d/tripo"));
  const reply = await fal.submit({ endpoint: "tripo3d/tripo/v2.5/image-to-3d", input: { image_url: "https://example.com/a.png" } }, who);
  assert.equal(reply["costUsd"], 0.5);
});

test("the daily caps hold across submits", async (t) => {
  const { fake, fal, ledger } = await setup(t);
  let n = 0;
  fake.route("POST", "https://queue.fal.run/fal-ai/meshy/v6/image-to-3d", () => accepted(`00000000-0000-0000-0000-00000000000${n++}`, "fal-ai/meshy"));
  await fal.submit({ endpoint: "fal-ai/meshy/v6/image-to-3d", input: { image_url: "https://e/1.png" } }, who);
  await fal.submit({ endpoint: "fal-ai/meshy/v6/image-to-3d", input: { image_url: "https://e/2.png" } }, who);
  await refusal(fal.submit({ endpoint: "fal-ai/meshy/v6/image-to-3d", input: { image_url: "https://e/3.png" } }, who), /today's \$2\.00 fal cap/);
  assert.equal(fake.submits().length, 2);
  assert.equal(ledger.spent("2026-12-16").usd, 1.6);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted(`10000000-0000-0000-0000-00000000000${n++}`));
  for (let i = 0; i < 3; i++) await fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: `p${i}` } }, who);
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "p9" } }, who), /cap of 5 fal requests/);
});

test("a submit records the request and follows only fal's queue origin", async (t) => {
  const { fake, fal, ledger, logs } = await setup(t);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", (call) => {
    assert.equal(call.auth, `Key ${KEY}`);
    return accepted();
  });
  const reply = await fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "a cat", num_images: 2 } }, who);
  assert.deepEqual([reply["requestId"], reply["costUsd"]], [ID, 0.02]);
  const record = ledger.byRequestId(ID)!;
  assert.equal(record.status, "submitted");
  assert.equal(record.caller.pid, 42);
  assert.ok(logs.every((entry) => !JSON.stringify(entry).includes(KEY)));

  fake.route("GET", `https://queue.fal.run/fal-ai/flux/requests/${ID}/status`, () => json({ status: "COMPLETED", logs: [] }));
  assert.equal((await fal.status({ requestId: ID }))["status"], "COMPLETED");

  fake.route("GET", `https://queue.fal.run/fal-ai/flux/requests/${ID}`, () => json({
    images: [{ url: "https://v3.fal.media/files/cat/a.png" }, { url: "https://evil.example/steal.png" }, { url: "http://v3.fal.media/x.png" }],
  }));
  fake.route("GET", "https://v3.fal.media/files/cat/a.png", () => new Response("PNGDATA"));
  const result = await fal.result({ requestId: ID });
  try {
    assert.deepEqual(result.files.map(({ name, size }) => [name, size]), [["a.png", 7]]);
    assert.equal(await readFile(result.files[0]!.path, "utf8"), "PNGDATA");
    assert.equal(object(result.reply)["skipped"] instanceof Array ? (result.reply["skipped"] as unknown[]).length : -1, 2);
  } finally {
    await result.cleanup();
  }
  const download = fake.calls.find((call) => call.url.startsWith("https://v3.fal.media/"))!;
  assert.equal(download.auth, null);
  assert.ok(!fake.calls.some((call) => call.url.includes("evil.example")));
});

test("queue URLs off fal's origin are never followed", async (t) => {
  const { fake, fal } = await setup(t);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => json({
    request_id: ID, status_url: `https://attacker.example/${ID}/status`, response_url: `https://queue.fal.run.attacker.example/${ID}`,
  }));
  const reply = await fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "x" } }, who);
  assert.match(String(reply["warning"]), /off its queue origin/);
  await refusal(fal.status({ requestId: ID }), /no fal queue URL/);
  await refusal(fal.result({ requestId: ID }), /no fal queue URL/);
  assert.equal(fake.calls.filter((call) => !call.url.startsWith("https://api.fal.ai/")).length, 1);
  await refusal(fal.status({ requestId: "11111111-2222-3333-4444-555555555555" }), /wasn't submitted through this broker/);
});

test("an unclear submit stays counted and is never resubmitted", async (t) => {
  const { fake, fal, ledger, ledgerPath } = await setup(t);
  fake.route("POST", "https://queue.fal.run/fal-ai/meshy/v6/image-to-3d", () => {
    throw new TypeError("fetch failed");
  });
  const input = { endpoint: "fal-ai/meshy/v6/image-to-3d", input: { image_url: "https://e/1.png" } };
  await refusal(fal.submit(input, who), /may have been queued and billed.*won't be resubmitted/);
  assert.equal(fake.submits().length, 1);
  assert.equal(ledger.spent("2026-12-16").usd, 0.8);
  await refusal(fal.submit(input, who), /uncertain and may have been billed/);
  assert.equal(fake.submits().length, 1);

  fake.route("POST", "https://queue.fal.run/fal-ai/meshy/v6/image-to-3d", () => json({ detail: "runner_server_error" }, 500));
  await refusal(fal.submit({ ...input, resubmit: true }, who), /fal answered 500.*won't be resubmitted/);
  assert.equal(fake.submits().length, 2);
  assert.equal(ledger.spent("2026-12-16").usd, 1.6);
  assert.deepEqual(new Ledger(ledgerPath).records.map((record) => record.status), ["uncertain", "uncertain"]);
});

test("a submit already accepted isn't repeated without --resubmit", async (t) => {
  const { fake, fal, tick } = await setup(t);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted());
  const input = { endpoint: "fal-ai/flux/schnell", input: { prompt: "a cat", seed: 1 } };
  await fal.submit(input, who);
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { seed: 1, prompt: "a cat" } }, who), new RegExp(`same input went to fal-ai/flux/schnell as ${ID}`));
  await fal.submit({ ...input, resubmit: true }, who);
  tick(25 * 3600_000);
  await fal.submit(input, who);
  assert.equal(fake.submits().length, 3);
});

test("a 4xx refusal releases the reservation; an exhausted balance says not to retry", async (t) => {
  const { fake, fal, ledger } = await setup(t);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => json({ detail: [{ msg: "field required" }] }, 422));
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: {} }, who), /fal answered 422/);
  assert.equal(ledger.spent("2026-12-16").requests, 0);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => json({ detail: "User is locked. Reason: Exhausted balance." }, 403));
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "y" } }, who), /needs credits\. Don't retry/);
});

test("a submit the broker never saw answered is uncertain after a restart", async (t) => {
  const { dir } = await setup(t);
  const path = join(dir, "crash.json");
  await writeFile(path, JSON.stringify({ records: [{
    id: "x", requestId: null, endpoint: "fal-ai/flux/schnell", inputHash: "h", cost: 0.4, status: "submitting", ts: NOON,
    caller: who, statusUrl: null, responseUrl: null, cancelUrl: null,
  }] }));
  const ledger = new Ledger(path);
  assert.equal(ledger.records[0]!.status, "uncertain");
  assert.equal(ledger.spent("2026-12-16").usd, 0.4);
  assert.ok(ledger.duplicate("fal-ai/flux/schnell", "h", NOON + 30 * 86400_000 - 1));
});

test("downloads don't follow redirects off fal's output hosts", async (t) => {
  const { fake, fal } = await setup(t);
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted());
  await fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "x" } }, who);
  fake.route("GET", `https://queue.fal.run/fal-ai/flux/requests/${ID}`, () => json({ images: [{ url: "https://v3b.fal.media/files/b/a.png" }] }));
  fake.route("GET", "https://v3b.fal.media/files/b/a.png", () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }));
  await refusal(fal.result({ requestId: ID }), /redirected off fal's output hosts/);
});

test("uploads go to fal's presigned URL without the key, and only to fal hosts", async (t) => {
  const { fake, fal } = await setup(t);
  const file = { name: "in.png", contentType: "image/png", data: Buffer.from("IMG").toString("base64") };
  fake.route("POST", "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", () => json({
    upload_url: "https://upload.example.com/put", file_url: "https://v3.fal.media/files/in.png",
  }));
  const request = { endpoint: "tripo3d/tripo/v2.5/image-to-3d", input: { image_url: "@upload:0" }, uploads: [file] };
  await refusal(fal.submit(request, who), /upload URL on upload\.example\.com/);
  fake.route("POST", "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", () => json({
    upload_url: "https://v3.fal.media/upload/signed?x=1", file_url: "https://v3.fal.media/files/in.png",
  }));
  fake.route("PUT", "https://v3.fal.media/upload/signed?x=1", (call) => {
    assert.equal(call.auth, null);
    assert.equal(call.body, "IMG");
    return new Response(null, { status: 200 });
  });
  fake.route("POST", "https://queue.fal.run/tripo3d/tripo/v2.5/image-to-3d", (call) => {
    assert.deepEqual(JSON.parse(call.body!), { image_url: "https://v3.fal.media/files/in.png" });
    return accepted(ID, "tripo3d/tripo");
  });
  await fal.submit(request, who);
  await refusal(fal.submit({ ...request, input: { image_url: "@upload:3" } }, who), /names no upload/);
});

async function runClient(cwd: string, socket: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const wrapper = process.env["FAL_TEST_CLIENT"];
  const [program, prefix] = wrapper === undefined ? [process.execPath, [join(HERE, "client.ts")]] : [wrapper, []];
  return new Promise((resolve) => {
    execFile(program, [...prefix, ...args], { cwd, env: { ...process.env, AGENT_FAL_SOCKET: socket } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr });
    });
  });
}

test("the client writes outputs into the caller's worktree and nowhere else", async (t) => {
  const { dir, fake, fal } = await setup(t);
  const worktree = join(dir, "worktree");
  await mkdir(join(worktree, ".git"), { recursive: true });
  await writeFile(join(worktree, "ref.png"), "REF");
  await writeFile(join(dir, "outside.png"), "SECRET");
  const socket = join(dir, "fal.sock");
  const server = createListener(fal, () => undefined, () => null);
  await listen(server, socket);
  t.after(() => server.close());

  fake.route("POST", "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", () => json({
    upload_url: "https://v3.fal.media/upload/1", file_url: "https://v3.fal.media/files/ref.png",
  }));
  fake.route("PUT", "https://v3.fal.media/upload/1", () => new Response(null, { status: 200 }));
  fake.route("POST", "https://queue.fal.run/tripo3d/tripo/v2.5/image-to-3d", () => accepted(ID, "tripo3d/tripo"));
  fake.route("GET", `https://queue.fal.run/tripo3d/tripo/requests/${ID}/status`, () => json({ status: "COMPLETED" }));
  fake.route("GET", `https://queue.fal.run/tripo3d/tripo/requests/${ID}`, () => json({ model_mesh: { url: "https://v3.fal.media/files/m/model.glb" } }));
  fake.route("GET", "https://v3.fal.media/files/m/model.glb", () => new Response("glTF-binary"));

  const out = await runClient(worktree, socket, ["run", "tripo3d/tripo/v2.5/image-to-3d", "--file", "image_url=ref.png"]);
  assert.equal(out.code, 0, out.stderr);
  const outputs = join(worktree, ".tmp", "fal", ID);
  assert.deepEqual((await readdir(outputs)).sort(), ["model.glb", "result.json"]);
  assert.equal(await readFile(join(outputs, "model.glb"), "utf8"), "glTF-binary");

  const again = await runClient(worktree, socket, ["result", ID]);
  assert.equal(again.code, 0, again.stderr);
  assert.ok((await readdir(outputs)).includes("1-model.glb"));

  const before = fake.calls.length;
  const escape = await runClient(worktree, socket, ["result", ID, "--out", join(dir, "elsewhere")]);
  assert.equal(escape.code, 1);
  assert.match(escape.stderr, /outside .*worktree/);
  const upload = await runClient(worktree, socket, ["submit", "tripo3d/tripo/v2.5/image-to-3d", "--file", "image_url=../outside.png"]);
  assert.equal(upload.code, 1);
  assert.match(upload.stderr, /only uploads files from your own worktree/);
  assert.equal(fake.calls.length, before);

  const models = await runClient(worktree, socket, ["models"]);
  assert.match(models.stdout, /tripo3d\/tripo\/v2\.5\/image-to-3d/);
  assert.ok(!models.stdout.includes(KEY));
});
