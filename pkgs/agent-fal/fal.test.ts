import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
      "meshy/v7.5/multi-image-to-3d": {
        price: 0.6,
        surcharges: [
          { fields: ["texture_resolution"], values: ["8K"], add: 0.2 },
          { fields: ["add_low_poly"], add: 0.4 },
          { fields: ["left_image_url", "back_image_url"], add: 0.15 },
        ],
      },
      "meshy/rigging/multi-animation": { price: 0.2, surcharges: [{ fields: ["animation_action_ids"], add: 0.12, perItem: true }] },
      "meshy/v7/retexture": { price: 0.3 },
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

const ESTIMATE = "https://api.fal.ai/v1/models/pricing/estimate";

test("malformed endpoint ids never reach fal", async (t) => {
  const { fake, fal } = await setup(t);
  await refusal(fal.submit({ endpoint: "constructor", input: {} }, who), /isn't a fal endpoint id/);
  await refusal(fal.submit({ endpoint: "fal-ai/../../v1/keys", input: {} }, who), /isn't a fal endpoint id/);
  await refusal(fal.submit({ endpoint: "https://evil.example/x", input: {} }, who), /isn't a fal endpoint id/);
  assert.equal(fake.calls.length, 0);
});

test("an endpoint without a known price is priced by fal's estimate", async (t) => {
  const { fake, fal, ledger } = await setup(t);
  fake.route("POST", ESTIMATE, (call) => {
    const item = object((object(JSON.parse(call.body!))["items"] as unknown[])[0]);
    assert.equal(item["endpoint_id"], "fal-ai/flux-pro/v1.1-ultra");
    assert.deepEqual(item["input"], { prompt: "x" });
    return json({ items: [{ status: "complete", cost_subtotal: "0.060000000", cost_total: "0.060000000" }] });
  });
  fake.route("POST", "https://queue.fal.run/fal-ai/flux-pro/v1.1-ultra", () => accepted(ID, "fal-ai/flux-pro"));
  const reply = await fal.submit({ endpoint: "fal-ai/flux-pro/v1.1-ultra", input: { prompt: "x" } }, who);
  assert.equal(reply["costUsd"], 0.06);
  assert.equal(ledger.spent("2026-12-16").usd, 0.06);
  assert.match(String(fal.models()["others"]), /any other endpoint/);
});

test("an endpoint fal can't price and the table doesn't know is refused", async (t) => {
  const { fake, fal } = await setup(t);
  fake.route("POST", ESTIMATE, () => json({ items: [{ status: "error", error: { type: "not_supported" }, cost_subtotal: null, cost_total: null }] }));
  fake.route("GET", "https://api.fal.ai/v1/models/pricing?endpoint_id=acme%2Fmystery%2Fv1", () => json({ prices: [{ endpoint_id: "acme/mystery/v1", unit_price: 0.02, unit: "unit", currency: "USD" }] }));
  await refusal(fal.submit({ endpoint: "acme/mystery/v1", input: { x: 1 } }, who),
    /can't price acme\/mystery\/v1 for this input \(not_supported\).*fal lists 0\.02 USD per unit\. It needs a price entry/);
  fake.route("POST", ESTIMATE, () => json({ items: [{ status: "partial", warnings: ["quantity_unavailable"], cost_subtotal: "0.01", cost_total: "0.01" }] }));
  await refusal(fal.submit({ endpoint: "acme/mystery/v1", input: { x: 2 } }, who), /needs a price entry/);
  fake.routes.delete(`POST ${ESTIMATE}`);
  await refusal(fal.submit({ endpoint: "acme/mystery/v2", input: { x: 3 } }, who), /estimate API answered 404.*needs a price entry/);
  assert.equal(fake.submits().length, 0);
});

test("caps hold for endpoints priced by fal's estimate", async (t) => {
  const { fake, fal, ledger } = await setup(t);
  fake.route("POST", ESTIMATE, () => json({ items: [{ status: "complete", cost_subtotal: "1.5", cost_total: "1.2" }] }));
  await refusal(fal.submit({ endpoint: "acme/big/v1", input: { x: 1 } }, who), /\$1\.50, over the \$1\.00 per-request cap/);
  fake.route("POST", ESTIMATE, () => json({ items: [{ status: "complete", cost_subtotal: "0.9", cost_total: "0.9" }] }));
  let n = 0;
  fake.route("POST", "https://queue.fal.run/acme/big/v1", () => accepted(`20000000-0000-0000-0000-00000000000${n++}`, "acme/big"));
  await fal.submit({ endpoint: "acme/big/v1", input: { x: 2 } }, who);
  await fal.submit({ endpoint: "acme/big/v1", input: { x: 3 } }, who);
  await refusal(fal.submit({ endpoint: "acme/big/v1", input: { x: 4 } }, who), /today's \$2\.00 fal cap/);
  await refusal(fal.submit({ endpoint: "acme/big/v1", input: { x: 2 } }, who), /--resubmit/);
  assert.equal(fake.submits().length, 2);
  assert.equal(ledger.spent("2026-12-16").usd, 1.8);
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

test("the shipped caps allow exactly $10 a request, $50 and 60 requests a UTC day", async (t) => {
  const { fake, fal, ledger, tick } = await setup(t, {
    endpoints: {
      "fal-ai/meshy/v6/image-to-3d": { price: 10 },
      "tripo3d/tripo/v2.5/image-to-3d": { price: 10.01 },
      "fal-ai/flux/schnell": { price: 0.01 },
    },
    limits: { perRequestUsd: 10, perDayUsd: 50, perDayRequests: 60 },
  });
  let n = 0;
  const id = () => `20000000-0000-0000-0000-${String(n++).padStart(12, "0")}`;
  fake.route("POST", "https://queue.fal.run/fal-ai/meshy/v6/image-to-3d", () => accepted(id(), "fal-ai/meshy"));
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted(id()));
  await refusal(fal.submit({ endpoint: "tripo3d/tripo/v2.5/image-to-3d", input: { image_url: "https://e/t.png" } }, who), /\$10\.01, over the \$10\.00 per-request cap/);
  for (let i = 0; i < 5; i++) await fal.submit({ endpoint: "fal-ai/meshy/v6/image-to-3d", input: { image_url: `https://e/${i}.png` } }, who);
  assert.equal(ledger.spent("2026-12-16").usd, 50);
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "over" } }, who), /\$0\.01\d* more would pass today's \$50\.00 fal cap \(\$50\.00 spent/);
  await refusal(fal.submit({ endpoint: "fal-ai/meshy/v6/image-to-3d", input: { image_url: "https://e/5.png" } }, who), /\$10\.0+ more would pass today's \$50\.00 fal cap/);
  assert.equal(fake.submits().length, 5);

  tick(24 * 60 * 60 * 1000);
  for (let i = 0; i < 60; i++) await fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: `p${i}` } }, who);
  await refusal(fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "p60" } }, who), /cap of 60 fal requests/);
  assert.equal(ledger.spent("2026-12-17").requests, 60);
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
  await refusal(fal.result({ op: "output", requestId: ID, index: 1 }), /redirected off fal's output hosts/);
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

test("two selected files reserve the full staging budget until delivery", { timeout: 10000 }, async (t) => {
  const { dir, fake, fal, keyFile } = await setup(t);
  assert.equal(config(keyFile).maxDownloadBytes, 512 * 1024 ** 2);
  assert.equal(config(keyFile).maxOutputBytes, 2 * 1024 ** 3);
  const socket = join(dir, "fal.sock");
  const server = createListener(fal, () => undefined, () => null);
  await listen(server, socket);
  t.after(() => server.close());
  const model = "https://v3.fal.media/model.glb";
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted());
  await fal.submit({ endpoint: "fal-ai/flux/schnell", input: {} }, who);
  fake.route("GET", `https://queue.fal.run/fal-ai/flux/requests/${ID}`, () => json({ model }));
  const full = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let downloads = 0;
  fake.route("GET", model, async () => {
    if (++downloads === 2) full.resolve();
    await release.promise;
    return new Response("glTF");
  });
  const select = () => runClient(dir, socket, ["result", ID, "--output", "1"]);
  const pending = Promise.all([select(), select()]);
  try {
    await full.promise;
    assert.match((await select()).stderr, /broker is busy/);
  } finally {
    release.resolve();
  }
  for (const result of await pending) assert.equal(result.code, 0, result.stderr);
  assert.equal((await select()).code, 0);
});

test("an oversized bundle can be listed and recovered one output at a time", async (t) => {
  const mesh = Buffer.alloc(256 * 1024 + 1, 0xab);
  const { dir, fake, fal } = await setup(t, { maxDownloadBytes: mesh.length });
  const socket = join(dir, "fal.sock");
  const server = createListener(fal, () => undefined, () => null);
  await listen(server, socket);
  t.after(() => server.close());
  const client = (...args: string[]) => runClient(dir, socket, ["result", ID, ...args]);
  const outputs = join(dir, ".tmp", "fal", ID);
  const model = "https://v3.fal.media/model.glb";
  const texture = "https://v3.fal.media/base.png";
  const preview = "https://v3.fal.media/preview.mp4";
  const body = { model, mesh: { url: model }, textures: [{ texture }], preview, other: "https://evil.example/out" };
  fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted());
  await fal.submit({ endpoint: "fal-ai/flux/schnell", input: {} }, who);
  fake.route("GET", `https://queue.fal.run/fal-ai/flux/requests/${ID}`, () => json(body));
  fake.route("GET", model, () => new Response(mesh));
  fake.route("GET", texture, () => new Response("PNG"));
  fake.route("GET", preview, () => new Response("MP4"));

  const bundle = await client();
  assert.equal(bundle.code, 1);
  assert.match(bundle.stderr, /262145 byte download limit.*--manifest.*--output/);
  assert.deepEqual(await readdir(outputs), []);
  fake.calls.length = 0;
  const manifest = await client("--manifest");
  assert.equal(manifest.code, 0, manifest.stderr);
  assert.match(manifest.stdout, /output 1: .*model\.glb\noutput 2: .*base\.png\noutput 3: .*preview\.mp4/);
  assert.deepEqual(JSON.parse(await readFile(join(outputs, "result.json"), "utf8")), body);
  assert.equal(fake.calls.length, 1);
  for (const index of [2, 1, 3]) {
    const selected = await client("--output", String(index));
    assert.equal(selected.code, 0, selected.stderr);
  }
  assert.deepEqual(await readFile(join(outputs, "model.glb")), mesh);
  assert.equal(await readFile(join(outputs, "base.png"), "utf8"), "PNG");
  assert.equal(await readFile(join(outputs, "preview.mp4"), "utf8"), "MP4");
  assert.match((await client("--output", "4")).stderr, /not on a fal output host/);
  assert.match((await client("--output", "5")).stderr, /no such output/);
  assert.equal((await client("--output", "0")).code, 2);
  assert.equal((await client("--manifest", "--output", "1")).code, 2);
  assert.deepEqual(fake.calls.filter((call) => !call.url.startsWith("https://queue.fal.run/"))
    .map(({ url, auth }) => [url, auth]), [[texture, null], [model, null], [preview, null]]);
  assert.ok(fake.calls.every((call) => call.method === "GET"));

  fake.route("GET", model, () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(mesh);
      controller.enqueue(Buffer.of(1));
      controller.close();
    },
  })));
  const tooBig = await client("--output", "1");
  assert.equal(tooBig.code, 1);
  assert.match(tooBig.stderr, /262145 byte download limit/);
  assert.ok(!(await readdir(outputs)).includes("1-model.glb"));
});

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

test("surcharges price the options a request sets", async (t) => {
  const { fake, fal } = await setup(t, { limits: { perRequestUsd: 1, perDayUsd: 5, perDayRequests: 10 } });
  let n = 0;
  const accept = () => accepted(`20000000-0000-0000-0000-00000000000${n++}`, "meshy/v7.5");
  fake.route("POST", "https://queue.fal.run/meshy/v7.5/multi-image-to-3d", accept);
  fake.route("POST", "https://queue.fal.run/meshy/rigging/multi-animation", accept);
  const cost = async (endpoint: string, input: JsonObject) => (await fal.submit({ endpoint, input }, who))["costUsd"];
  assert.equal(await cost("meshy/v7.5/multi-image-to-3d", { image_urls: ["https://e/a.png"], texture_resolution: "2k", add_low_poly: false }), 0.6);
  assert.equal(await cost("meshy/v7.5/multi-image-to-3d", {
    image_urls: ["https://e/b.png"], texture_resolution: "8k", left_image_url: "x", back_image_url: "y",
  }), 0.95);
  await refusal(fal.submit({ endpoint: "meshy/v7.5/multi-image-to-3d", input: {
    image_urls: ["https://e/c.png"], texture_resolution: "8k", add_low_poly: true, left_image_url: "x",
  } }, who), /\$1\.35, over the \$1\.00 per-request cap/);
  assert.equal(await cost("meshy/rigging/multi-animation", { model_url: "https://e/m.glb", animation_action_ids: [1, 2, 3] }), 0.56);
  await refusal(fal.submit({ endpoint: "meshy/rigging/multi-animation", input: { model_url: "https://e/n.glb", animation_action_ids: [1, 2, 3, 4, 5, 6, 7] } }, who), /\$1\.04, over the \$1\.00 per-request cap/);
});

test("the client uploads meshes from the worktree as model inputs", async (t) => {
  const { dir, fake, fal } = await setup(t);
  const worktree = join(dir, "worktree");
  await mkdir(join(worktree, ".git"), { recursive: true });
  await writeFile(join(worktree, "mesh.glb"), "glTF");
  await writeFile(join(worktree, "mesh.fbx"), "FBX");
  const socket = join(dir, "fal.sock");
  const server = createListener(fal, () => undefined, () => null);
  await listen(server, socket);
  t.after(() => server.close());
  const types: string[] = [];
  fake.route("POST", "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", (call) => {
    const { content_type, file_name } = object(JSON.parse(call.body!));
    types.push(`${String(file_name)} ${String(content_type)}`);
    return json({ upload_url: `https://v3.fal.media/upload/${String(file_name)}`, file_url: `https://v3.fal.media/files/${String(file_name)}` });
  });
  fake.route("PUT", "https://v3.fal.media/upload/mesh.glb", () => new Response(null, { status: 200 }));
  fake.route("PUT", "https://v3.fal.media/upload/mesh.fbx", () => new Response(null, { status: 200 }));
  fake.route("POST", "https://queue.fal.run/meshy/v7/retexture", (call) => {
    assert.equal(object(JSON.parse(call.body!))["model_url"], "https://v3.fal.media/files/mesh.glb");
    return accepted("30000000-0000-0000-0000-000000000000", "meshy/v7");
  });
  const out = await runClient(worktree, socket, ["submit", "meshy/v7/retexture", "--file", "model_url=mesh.glb", "--set", "text_style_prompt=rusty"]);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(types, ["mesh.glb model/gltf-binary"]);
  fake.route("POST", ESTIMATE, () => json({ items: [{ status: "complete", cost_subtotal: "0.3", cost_total: "0.3" }] }));
  fake.route("POST", "https://queue.fal.run/acme/remesh/v1", (call) => {
    assert.equal(object(JSON.parse(call.body!))["mesh_url"], "https://v3.fal.media/files/mesh.fbx");
    return accepted("30000000-0000-0000-0000-000000000001", "acme/remesh");
  });
  const unknown = await runClient(worktree, socket, ["submit", "acme/remesh/v1", "--file", "mesh_url=mesh.fbx"]);
  assert.equal(unknown.code, 0, unknown.stderr);
  const models = await runClient(worktree, socket, ["models"]);
  assert.match(models.stdout, /meshy\/rigging\/multi-animation {2}\$0\.20 \(\+\$0\.12 each animation_action_ids\)/);
  assert.match(models.stdout, /any other endpoint is allowed/);
});

test("internal errors reach the client and the journal with their cause, never the key", async (t) => {
  const { dir, fake, fal, ledger } = await setup(t);
  const plain = join(dir, "plain");
  await mkdir(plain);
  await writeFile(join(plain, "chest.png"), "PNG");
  const logs: JsonObject[] = [];
  const socket = join(dir, "fal.sock");
  const server = createListener(fal, (record) => logs.push(record), () => null);
  await listen(server, socket);
  t.after(() => server.close());
  fake.route("POST", "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", () => {
    throw new TypeError("fetch failed", { cause: new Error(`WebAssembly is not defined (Authorization: Key ${KEY})`) });
  });

  const out = await runClient(plain, socket, ["run", "tripo3d/tripo/v2.5/image-to-3d", "--file", "image_url=chest.png"]);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /internal error: TypeError: fetch failed <- Error: WebAssembly is not defined \(Authorization: Key \[redacted\]\)/);
  const record = logs.find((entry) => entry["event"] === "refused");
  assert.ok(record !== undefined);
  assert.match(String(record["error"]), /fetch failed <- Error: WebAssembly is not defined/);
  assert.match(String(record["stack"]), /TypeError: fetch failed\n\s+at /);
  assert.ok(!JSON.stringify(logs).includes("test-key-secret") && !out.stderr.includes("test-key-secret"));
  assert.equal(fake.submits().length, 0);
  assert.equal(ledger.spent("2026-12-16").requests, 0);
});

async function command(program: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(program, args, (error, _stdout, stderr) => error === null ? resolve() : reject(new Error(`${program} failed: ${stderr}`)));
  });
}

test("the built broker uploads, submits and downloads over https under --jitless", {
  skip: process.env["FAL_TEST_BROKER"] === undefined && "set FAL_TEST_BROKER to a bundled broker.mjs",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fal-https-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const [tlsKey, tlsCert] = [join(dir, "tls.key"), join(dir, "tls.crt")];
  await command("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost", "-days", "1", "-keyout", tlsKey, "-out", tlsCert]);

  const seen: string[] = [];
  let uploaded = "";
  const app = "tripo3d/tripo";
  const httpsServer = createHttpsServer({ key: await readFile(tlsKey), cert: await readFile(tlsCert) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      seen.push(`${req.method} ${path} ${req.headers.authorization ?? "-"}`);
      const send = (status: number, value?: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(value === undefined ? undefined : typeof value === "string" ? value : JSON.stringify(value));
      };
      const route = `${req.method} ${path}`;
      if (route === "POST /storage/upload/initiate?storage_type=fal-cdn-v3") send(200, { upload_url: `${base}/upload/1`, file_url: `${base}/files/in.png` });
      else if (route === "PUT /upload/1") {
        uploaded = Buffer.concat(chunks).toString("utf8");
        send(200);
      } else if (route === "POST /tripo3d/tripo/v2.5/image-to-3d") {
        send(200, { request_id: ID, status_url: `${base}/${app}/requests/${ID}/status`, response_url: `${base}/${app}/requests/${ID}`, cancel_url: `${base}/${app}/requests/${ID}/cancel` });
      } else if (route === `GET /${app}/requests/${ID}/status`) send(200, { status: "COMPLETED" });
      else if (route === `GET /${app}/requests/${ID}`) send(200, { model_mesh: { url: `${base}/files/model.glb` } });
      else if (route === "GET /files/model.glb") send(302, "", { location: "/files/real.glb" });
      else if (route === "GET /files/real.glb") send(200, "glTF-binary");
      else send(404, { detail: "no route" });
    });
  });
  await new Promise<void>((resolve) => httpsServer.listen(0, resolve));
  t.after(() => httpsServer.close());
  const base = `https://localhost:${(httpsServer.address() as AddressInfo).port}`;

  const keyFile = join(dir, "key");
  await writeFile(keyFile, `${KEY}\n`);
  const configFile = join(dir, "fal.json");
  await writeFile(configFile, JSON.stringify({
    keyFile, queueUrl: base, restUrl: base, apiUrl: base, outputHosts: [base.slice(8)], uploadHosts: [base.slice(8)],
    endpoints: { "tripo3d/tripo/v2.5/image-to-3d": { price: 0.5 } },
    limits: { perRequestUsd: 2, perDayUsd: 10, perDayRequests: 60 },
  }));
  const socket = join(dir, "fal.sock");
  const broker = spawn(process.execPath, ["--jitless", "--use-openssl-ca", process.env["FAL_TEST_BROKER"]!,
    "--config", configFile, "--socket", socket, "--state", join(dir, "ledger.json")], {
    env: { ...process.env, SSL_CERT_FILE: tlsCert, NODE_EXTRA_CA_CERTS: tlsCert },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let journal = "";
  broker.stdout.on("data", (chunk: Buffer) => { journal += chunk.toString("utf8"); });
  t.after(() => broker.kill());
  for (let tries = 0; await access(socket).then(() => false, () => true); tries++) {
    assert.ok(tries < 100 && broker.exitCode === null, `the broker didn't start: ${journal}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const plain = join(dir, "plain");
  await mkdir(plain);
  await writeFile(join(plain, "chest.png"), "PNG");
  const out = await runClient(plain, socket, ["run", "tripo3d/tripo/v2.5/image-to-3d", "--file", "image_url=chest.png", "--out", "out", "--timeout", "60"]);
  assert.equal(out.code, 0, `${out.stderr}\n${journal}`);
  assert.equal(await readFile(join(plain, "out", "model.glb"), "utf8"), "glTF-binary");
  assert.equal(uploaded, "PNG");
  const auth = `Key ${KEY}`;
  assert.ok(seen.includes(`POST /tripo3d/tripo/v2.5/image-to-3d ${auth}`), seen.join("\n"));
  assert.ok(seen.includes("PUT /upload/1 -") && seen.includes("GET /files/real.glb -"), seen.join("\n"));
  assert.ok(!journal.includes("test-key-secret"));
});

const PIN = {
  name: "pin", worktree: "/w/sabrefish/", budgetUsd: 5, since: "2026-12-16T00:00:00Z", expires: "2026-12-19T00:00:00Z",
};
const pin = caller({ cwd: "/w/sabrefish/src", root: "/w/sabrefish", sandbox: "test", session: "" }, 43);
const MESHY = "fal-ai/meshy/v6/image-to-3d";

async function allowanceSetup(t: TestContext) {
  const env = await setup(t, { limits: { perRequestUsd: 1, perDayUsd: 2, perDayRequests: 60 }, allowances: [PIN] });
  let n = 0;
  env.fake.route("POST", `https://queue.fal.run/${MESHY}`, () => accepted(`30000000-0000-0000-0000-${String(n++).padStart(12, "0")}`, "fal-ai/meshy"));
  let i = 0;
  const submit = (who: typeof pin, allowance: string | null) => env.fal.submit({ endpoint: MESHY, input: { image_url: `https://e/${i++}.png` } }, who, allowance);
  return { ...env, submit };
}

test("an allowance replaces the daily dollar cap with a budget for its whole window", async (t) => {
  const { fake, fal, ledger, submit, tick } = await allowanceSetup(t);
  // Spent through the shared socket before the allowance: counted because its caller was in the worktree.
  await submit(pin, null);
  await submit(pin, "pin");
  await submit(pin, "pin");
  assert.equal(ledger.spent("2026-12-16").usd, 2.4);
  // Everyone else keeps today's cap, which counts the allowance's spend.
  await refusal(submit(who, null), /today's \$2\.00 fal cap/);
  await refusal(submit(pin, null), /today's \$2\.00 fal cap/);
  // UTC rollover gives the allowance nothing new.
  tick(86400_000);
  await submit(pin, "pin");
  await submit(pin, "pin");
  await submit(pin, "pin");
  await refusal(submit(pin, "pin"), /\$0\.80 more would pass the pin allowance of \$5\.00 \(\$4\.80 used since 2026-12-16T00:00:00\.000Z\)/);
  await refusal(submit(who, null), /today's \$2\.00 fal cap/);
  const models = fal.models("pin");
  assert.deepEqual(object(models["allowance"])["remainingUsd"], 0.2);
  assert.equal(fal.models()["allowance"], undefined);
  assert.equal(ledger.records.filter((record) => record.allowance === "pin").length, 5);
  assert.equal(fake.submits().length, 6);
});

test("an exhausted or expired allowance can't fall back to the daily cap", async (t) => {
  const { fake, fal, submit, tick } = await allowanceSetup(t);
  for (let i = 0; i < 2; i++) await submit(pin, "pin");
  tick(86400_000);
  for (let i = 0; i < 4; i++) await submit(pin, "pin");
  await refusal(submit(pin, "pin"), /pass the pin allowance/);
  // A new UTC day with room under the daily cap: the shared socket still holds the worktree to its budget.
  tick(86400_000);
  await refusal(submit(pin, null), /pass the pin allowance of \$5\.00 \(\$4\.80 used/);
  await refusal(submit(pin, "pin"), /pass the pin allowance/);
  await submit(who, null);
  // Past the window its socket refuses everything, and the shared socket keeps the budget.
  tick(86400_000);
  await refusal(submit(pin, "pin"), /runs from 2026-12-16T00:00:00\.000Z to 2026-12-19T00:00:00\.000Z, so its socket refuses/);
  await refusal(submit(pin, null), /pass the pin allowance/);
  const outside = caller({ cwd: "/w/sabrefish-2", root: "/w/sabrefish-2", sandbox: "test", session: "" }, 44);
  await submit(outside, null);
  // Once the ledger may have dropped its submits, the worktree gets nothing until the entry is removed.
  tick(30 * 86400_000);
  await refusal(submit(pin, null), /too old to count; ask the user to remove it/);
  await submit(who, null);
  assert.equal(object(fal.models("pin")["allowance"])["active"], false);
  assert.equal(fake.submits().length, 9);
});

test("an allowance's socket refuses before its window", async (t) => {
  const env = await setup(t, { limits: { perRequestUsd: 1, perDayUsd: 2, perDayRequests: 60 }, allowances: [{ ...PIN, since: "2026-12-17T00:00:00Z" }] });
  await refusal(env.fal.submit({ endpoint: MESHY, input: {} }, pin, "pin"), /so its socket refuses every submit now/);
  assert.equal(env.fake.submits().length, 0);
});

test("the shared socket holds a worktree caller to its allowance only when it is inside", async (t) => {
  const { submit } = await allowanceSetup(t);
  const nested = caller({ cwd: "/w/sabrefish/a/b", root: "/elsewhere", sandbox: "test", session: "" }, 45);
  await submit(nested, null);
  await submit(pin, null);
  await refusal(submit(nested, null), /today's \$2\.00 fal cap/);
});

test("an allowance keeps the per-request and request-count caps", async (t) => {
  const env = await setup(t, { limits: { perRequestUsd: 0.5, perDayUsd: 2, perDayRequests: 1 }, allowances: [PIN] });
  env.fake.route("POST", "https://queue.fal.run/fal-ai/flux/schnell", () => accepted());
  await refusal(env.fal.submit({ endpoint: MESHY, input: {} }, pin, "pin"), /over the \$0\.50 per-request cap/);
  await env.fal.submit({ endpoint: "fal-ai/flux/schnell", input: {} }, pin, "pin");
  await refusal(env.fal.submit({ endpoint: "fal-ai/flux/schnell", input: { prompt: "b" } }, pin, "pin"), /cap of 1 fal requests/);
});

test("concurrent and unclear submits count against an allowance", async (t) => {
  const { fake, fal, submit } = await allowanceSetup(t);
  const hold = Promise.withResolvers<void>();
  let n = 0;
  fake.route("POST", `https://queue.fal.run/${MESHY}`, async () => {
    n++;
    await hold.promise;
    return json({ detail: "boom" }, 502);
  });
  const settled = Promise.allSettled(Array.from({ length: 7 }, () => submit(pin, "pin")));
  await new Promise((resolve) => setTimeout(resolve, 50));
  hold.resolve();
  const results = await settled;
  // $0.80 each: six in flight fill $4.80 of the $5 budget, so the seventh is refused before reaching fal,
  // and the six unclear answers stay counted.
  assert.equal(n, 6);
  assert.ok(results.every((result) => result.status === "rejected"));
  assert.equal(results.filter((result) => result.status === "rejected" && /pass the pin allowance/.test(String(result.reason))).length, 1);
  await refusal(submit(pin, "pin"), /pass the pin allowance/);
  assert.equal(object(fal.models("pin")["allowance"])["spentUsd"], 4.8);
});

test("an unknown allowance refuses every submit", async (t) => {
  const { fake, fal, submit } = await allowanceSetup(t);
  await refusal(submit(pin, "other"), /allowance other isn't configured/);
  assert.throws(() => fal.models("other"), Refused);
  assert.equal(fake.submits().length, 0);
});

test("allowance config is checked", () => {
  const bad = (entry: JsonObject) => assert.throws(() => parseConfig({ keyFile: "k", endpoints: {}, limits: { perRequestUsd: 1, perDayUsd: 1, perDayRequests: 1 }, allowances: [{ ...PIN, ...entry }] }), TypeError);
  bad({ name: "Pin!" });
  bad({ worktree: "relative" });
  bad({ worktree: "/w/../etc" });
  bad({ budgetUsd: 0 });
  bad({ expires: PIN.since });
  bad({ expires: "2027-02-01T00:00:00Z" });
  bad({ since: "yesterday" });
  assert.throws(() => parseConfig({ keyFile: "k", endpoints: {}, limits: { perRequestUsd: 1, perDayUsd: 1, perDayRequests: 1 }, allowances: [PIN, PIN] }), TypeError);
});

async function ask(socket: string, request: JsonObject): Promise<JsonObject> {
  const { createConnection } = await import("node:net");
  return new Promise((resolve, reject) => {
    const connection = createConnection(socket, () => connection.end(`${JSON.stringify(request)}\n`));
    let text = "";
    connection.on("data", (chunk) => { text += chunk.toString(); });
    connection.on("end", () => { resolve(object(JSON.parse(text))); });
    connection.on("error", reject);
  });
}

test("only the allowance's own socket gets the allowance", async (t) => {
  const { dir, fal } = await allowanceSetup(t);
  const shared = createListener(fal, () => undefined, () => null);
  const scoped = createListener(fal, () => undefined, () => null, undefined, "pin");
  await mkdir(join(dir, "pin"));
  await listen(shared, join(dir, "fal.sock"));
  await listen(scoped, join(dir, "pin", "fal.sock"));
  t.after(() => { shared.close(); scoped.close(); });
  const input = { endpoint: MESHY, caller: { cwd: "/w/sabrefish", root: "/w/sabrefish" } };
  for (let i = 0; i < 2; i++) assert.equal((await ask(join(dir, "pin", "fal.sock"), { op: "submit", ...input, input: { i } }))["ok"], true);
  const refused = await ask(join(dir, "fal.sock"), { op: "submit", ...input, input: { i: 9 } });
  assert.match(String(refused["error"]), /today's \$2\.00 fal cap/);
  assert.equal(object((await ask(join(dir, "pin", "fal.sock"), { op: "models" }))["allowance"])["spentUsd"], 1.6);
  assert.equal((await ask(join(dir, "fal.sock"), { op: "models", allowance: "pin" }))["allowance"], undefined);
});
