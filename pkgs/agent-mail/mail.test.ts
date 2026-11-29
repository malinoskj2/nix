import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setInterval } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { readConfig } from "./config.ts";
import { BOB, email, FakeJmap, fastmailAuth, header, KANNA, OWNER, TOHRU, TOKEN } from "./fake-jmap.ts";
import { Jmap } from "./jmap.ts";
import { Mail } from "./mail.ts";
import { MAX_LINE, object, objects, parseJson, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";
import { serve } from "./socket-server.ts";
import { State } from "./state.ts";

// eslint-disable-next-line @typescript-eslint/strict-void-return -- execFile has a custom promisified implementation in Node.
const execute = promisify(execFile);
const HERE = fileURLToPath(new URL(".", import.meta.url));
const LATER = "2099-01-01T00:00:00Z";

async function jsonReply(socket: Socket, { disconnected = false } = {}): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.setTimeout(4000, () => { socket.destroy(new Error("fixture socket timed out")); });
    socket.on("error", (error) => {
      if (!disconnected && !(chunks.length !== 0 && object(error)["code"] === "ECONNRESET")) reject(error);
    });
    socket.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    socket.on("close", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? object(parseJson(text)) : {});
      } catch (error) {
        reject(error instanceof Error ? error : new Error("invalid fixture reply"));
      }
    });
  });
}

async function ask(path: string, line: string): Promise<JsonObject> {
  const socket = createConnection(path);
  const response = jsonReply(socket);
  socket.once("connect", () => { socket.end(line); });
  return response;
}

function portedCommand(kind: "client" | "broker"): { program: string; args: string[] } {
  const wrapper = process.env[kind === "client" ? "MAIL_TEST_CLIENT" : "MAIL_TEST_BROKER"];
  return wrapper !== undefined
    ? { program: wrapper, args: [] }
    : { program: process.execPath, args: [join(HERE, `${kind}.ts`)] };
}

async function fixture(t: TestContext, deadline?: number) {
  const dir = await mkdtemp(join(tmpdir(), "mail-test-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "run");
  const configPath = join(dir, "config.json");
  const statePath = join(dir, "state.json");
  const tokenFile = join(dir, "token");
  const domainFile = join(dir, "domain");
  const home = join(dir, "home");
  const fake = new FakeJmap();
  const session = await fake.listen();
  t.after(async () => {
    fake.server.closeAllConnections();
    return new Promise<void>((done) => { fake.server.close(() => done()); });
  });
  await Promise.all([
    writeFile(tokenFile, `${TOKEN}\n`),
    writeFile(domainFile, "example.com\n"),
    mkdir(root),
    mkdir(home),
    writeFile(configPath, JSON.stringify({
      agents: { kanna: { name: "Kanna" }, tohru: { name: "Tohru" } },
      ownerLocalParts: ["jesse"], ownerAddresses: ["jesse@owner.test"], tokenFile, domainFile, session,
      limits: { perHour: 3, perDay: 5, totalPerDay: 8 },
    })),
  ]);
  const config = readConfig(configPath);
  const jmap = new Jmap(session, tokenFile);
  const logs: JsonObject[] = [];
  const log = (record: JsonObject) => { logs.push(record); };
  const mail = new Mail(config, jmap, new State(statePath), log);
  const servers = await serve({ root, config, mail, log, ...(deadline === undefined ? {} : { deadline }) });
  t.after(async () => {
    for (const server of servers) {
      await new Promise<void>((done) => { server.close(() => done()); });
    }
  });
  for (const item of [
    email("e1", BOB, KANNA, { subject: "hello kanna", headers: [fastmailAuth("gmail.test")] }),
    email("e2", BOB, TOHRU, { subject: "for tohru only" }),
    email("e3", BOB, "xkanna@example.com", { subject: "lookalike" }),
    email("e4", "evil@bad.test", TOHRU, {
      subject: "forged delivered-to",
      headers: [header("Received", "from evil"), header("X-Delivered-to", KANNA)],
    }),
    email("e5", "eve@bad.test", OWNER, { subject: "cc kanna", cc: [KANNA] }),
    email("e6", BOB, KANNA, { subject: "kanna's sent copy", mailbox: "sent" }),
  ]) fake.emails.set(string(item["id"]), item);

  const sock = (agent: string | null) => agent !== null ? join(root, "agent", agent, "mail.sock") : join(root, "control.sock");
  const raw = async (agent: string | null, request: JsonObject) => ask(sock(agent), `${JSON.stringify(request)}\n`);
  const ok = async (agent: string | null, request: JsonObject) => {
    const reply = await raw(agent, request);
    assert.equal(reply["ok"], true, JSON.stringify(reply));
    return reply;
  };
  const refused = async (agent: string | null, request: JsonObject, fragment: string) => {
    const reply = await raw(agent, request);
    assert.equal(reply["ok"], false, JSON.stringify(reply));
    assert(string(reply["error"]).includes(fragment), JSON.stringify(reply));
  };
  const grant = async (maxSends = 1) => object((await ok(null, {
    op: "grant", agent: "kanna", to: [BOB], purpose: "ask bob for the date", maxSends,
  }))["grant"]);
  const env = { AGENT_MAIL_ROOT: root, HOME: home, LC_ALL: "C.UTF-8" };
  const client = async (args: string[], {
    extra = {}, cwd = home, input,
  }: { extra?: Record<string, string>; cwd?: string; input?: Buffer } = {}) => {
    const { program, args: prefix } = portedCommand("client");
    try {
      const execution = execute(program, [...prefix, ...args], { env: { ...env, ...extra }, cwd, timeout: 5000 });
      execution.child.stdin?.end(input);
      const result = await execution;
      return { ...result, code: 0 };
    } catch (error) {
      const details = object(error);
      return { code: details["code"], stdout: string(details["stdout"]), stderr: string(details["stderr"]) };
    }
  };
  return {
    dir, root, home, env, configPath, statePath, tokenFile, domainFile, fake, jmap, logs, sock, raw, ok, refused, grant, client,
    records: (event: string) => logs.filter((record) => record["event"] === event),
  };
}

const list = { op: "list" };
const status = { op: "identity-status" };
const grantList = { op: "grants" };
const sent = { op: "sent" };
const get = (id: string) => ({ op: "get", id });
const message = (to = OWNER, grant?: unknown) => ({ op: "send", to: [to], subject: "s", text: "t", grant });
const statuses = (reply: JsonObject) => objects(reply["sends"]).map((record) => record["status"]);
const ids = (reply: JsonObject) => objects(reply["messages"]).map((item) => string(item["id"])).sort();

void test("list shows exact recipients and hides Sent", async (t) => {
  const f = await fixture(t);
  const reply = await f.ok("kanna", { ...list, agent: "tohru" });
  assert.equal(reply["address"], KANNA);
  assert.deepEqual(ids(reply), ["e1", "e5"]);
  assert(objects(reply["messages"]).every((item) => item["trust"] === "untrusted"));
  assert.deepEqual(ids(await f.ok("tohru", list)), ["e2", "e4"]);
});

void test("read refuses other mail and marks only the requesting mailbox", async (t) => {
  const f = await fixture(t);
  for (const id of ["e2", "e3", "e4", "e6", "nope"]) await f.refused("kanna", get(id), "no such message");
  const reply = await f.ok("kanna", get("e1"));
  assert.equal(object(reply["message"])["body"], "secret body of e1");
  assert.deepEqual(f.fake.emails.get("e1")?.["keywords"], { "agentmail-seen-kanna": true });
  assert.deepEqual(ids(await f.ok("kanna", { ...list, new: true })), ["e5"]);
});

void test("identity status and repeated or concurrent creation are idempotent", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.ok("kanna", status), { ok: true, exists: false, address: KANNA, name: "Kanna" });
  const create = { op: "identity-create" };
  const [first, second] = await Promise.all([f.ok("kanna", create), f.ok("kanna", create)]);
  assert.deepEqual([first["created"], second["created"]] .sort((a, b) => Number(a) - Number(b)), [false, true]);
  assert.equal(first["id"], second["id"]);
  assert.equal(f.fake.identitySets, 1);
  assert.equal((await f.ok("kanna", status))["exists"], true);
  assert.deepEqual(f.records("identity-create").map((record) => record["result"]), ["created", "exists"]);
  assert.equal(f.fake.identities.filter((identity) => identity.email === KANNA).length, 1);
});

void test("the owner can be mailed from the socket owner's identity", async (t) => {
  const f = await fixture(t);
  const reply = await f.ok("kanna", {
    ...message("Jesse@Example.com"), from: TOHRU, agent: "tohru",
    cc: ["jesse@owner.test"], subject: "hi\r\nBcc: x@y.z", text: "body text",
  });
  assert.equal(reply["from"], KANNA);
  const item = f.fake.emails.get(string(reply["id"]));
  assert(item);
  assert.deepEqual(item["from"], [{ name: "Kanna", email: KANNA }]);
  assert.equal(item["subject"], "hi Bcc: x@y.z");
  assert.deepEqual(item["mailboxIds"], { sent: true });
  const submission = f.fake.submissions.at(-1);
  assert.deepEqual(object(submission?.["envelope"])["mailFrom"], { email: KANNA });
  assert.equal(f.fake.identities.at(-1)?.email, KANNA);
  assert.equal(submission?.["identityId"], f.fake.identities.at(-1)?.id);
  const entry = f.records("send").at(-1);
  assert.deepEqual([entry?.["agent"], entry?.["to"], entry?.["result"]], ["kanna", [OWNER, "jesse@owner.test"], "sent"]);
  assert(!JSON.stringify(f.logs).includes("body text"));
});

void test("recipients outside the owner need the matching live grant", async (t) => {
  const f = await fixture(t);
  await f.refused("kanna", message(BOB), "needs Jesse's OK");
  await f.refused("kanna", { ...message(), to: [OWNER, KANNA] }, KANNA);
  await f.refused("kanna", { ...message(), cc: [KANNA] }, KANNA);
  await f.refused("kanna", { op: "grant", agent: "kanna", to: [BOB], purpose: "p" }, "unknown op");
  await f.refused(null, message(), "unknown op");
  const grant = await f.grant(2);
  const send = message(BOB, grant["id"]);
  await f.refused("tohru", send, "isn't a live grant for tohru");
  await f.refused("kanna", message("carol@gmail.test", grant["id"]), "carol@gmail.test");
  await f.ok("kanna", send);
  await f.ok("kanna", send);
  await f.refused("kanna", send, "used all 2 sends");
  const second = await f.grant();
  await f.ok(null, { op: "revoke", id: second["id"] });
  await f.refused("kanna", message(BOB, second["id"]), "isn't a live grant");
});

void test("concurrent sends cannot exceed the hourly rate or grant ceiling", async (t) => {
  const f = await fixture(t);
  const requests = await Promise.all(Array.from({ length: 4 }, async () => f.raw("kanna", message())));
  assert.equal(requests.filter((reply) => reply["ok"] === true).length, 3);
  assert(requests.some((reply) => string(reply["error"]).includes("in the last hour")));
  assert.equal(new State(f.statePath).sends.length, 3);
  const grant = object((await f.ok(null, { op: "grant", agent: "tohru", to: [BOB], purpose: "one", maxSends: 1 }))["grant"]);
  const race = await Promise.all([f.raw("tohru", message(BOB, grant["id"])), f.raw("tohru", message(BOB, grant["id"]))]);
  assert.equal(race.filter((reply) => reply["ok"] === true).length, 1);
  assert(race.some((reply) => string(reply["error"]).includes("used all 1 sends")));
});

void test("a reply to a grant Message-ID must match its counterpart and mailbox", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const result = await f.ok("kanna", message(BOB, grant["id"]));
  const headers = [header("In-Reply-To", `<${string(result["messageId"])}>`)];
  f.fake.emails.set("r1", email("r1", BOB, KANNA, { subject: "re: date?", receivedAt: LATER, headers }));
  f.fake.emails.set("r2", email("r2", "mallory@bad.test", KANNA, { subject: "re: date?", receivedAt: LATER, headers }));
  f.fake.emails.set("r3", email("r3", BOB, KANNA, { subject: "unrelated", receivedAt: LATER }));
  f.fake.emails.set("r4", email("r4", BOB, TOHRU, { subject: "re", receivedAt: LATER, headers }));
  const trust = new Map(objects((await f.ok("kanna", list))["messages"]).map((item) => [item["id"], item["trust"]]));
  assert.deepEqual(["r1", "r2", "r3"].map((id) => trust.get(id)), ["expected", "untrusted", "untrusted"]);
  assert.equal(object((await f.ok("kanna", get("r1")))["message"])["purpose"], "ask bob for the date");
  assert.equal(object((await f.ok("tohru", get("r4")))["message"])["trust"], "untrusted");
});

void test("inbound expectation requires the top Fastmail authentication run and date", async (t) => {
  const f = await fixture(t);
  await f.ok(null, { op: "grant", agent: "kanna", from: ["@github.test"], purpose: "verification code", ttl: 1800 });
  const pass = fastmailAuth("github.test");
  const sender = "noreply@github.test";
  f.fake.emails.set("a1", email("a1", sender, KANNA, { subject: "code", receivedAt: LATER, headers: [pass] }));
  f.fake.emails.set("a2", email("a2", sender, KANNA, { subject: "spoofed", receivedAt: LATER }));
  f.fake.emails.set("a3", email("a3", sender, KANNA, {
    subject: "forged results lower down",
    receivedAt: LATER, headers: [fastmailAuth("github.test", "fail"), header("Received", "from evil"), pass],
  }));
  f.fake.emails.set("a4", email("a4", sender, KANNA, { subject: "early", receivedAt: "2000-01-01T00:00:00Z", headers: [pass] }));
  const trust = new Map(objects((await f.ok("kanna", list))["messages"]).map((item) => [item["id"], item["trust"]]));
  assert.deepEqual(["a1", "a2", "a3", "a4"].map((id) => trust.get(id)), ["expected", "untrusted", "untrusted", "untrusted"]);
});

void test("grant validation refuses unknown agents, missing counterparts, invalid addresses and TTL", async (t) => {
  const f = await fixture(t);
  const grant = { op: "grant", agent: "kanna", purpose: "p" };
  await f.refused(null, { ...grant, agent: "nobody", to: [BOB] }, "unknown agent");
  await f.refused(null, grant, "needs --to or --from");
  await f.refused(null, { ...grant, to: ["Bob <a@b.test>"] }, "not a plain");
  await f.refused(null, { ...grant, to: [BOB], ttl: 30 * 86400 }, "ttl");
});

void test("missing secrets fail closed", async (t) => {
  const f = await fixture(t);
  await unlink(f.domainFile);
  await f.refused("kanna", list, "fastmail-domain-agent");
  await writeFile(f.domainFile, "example.com");
  await unlink(f.tokenFile);
  await f.refused("kanna", list, "fastmail-token-agent");
});

void test("logs include metadata but omit message bodies and token", async (t) => {
  const f = await fixture(t);
  await f.ok("kanna", get("e1"));
  await f.ok("kanna", { ...message(), text: "unique-body-marker" });
  const text = JSON.stringify(f.logs);
  for (const secret of ["secret body", "unique-body-marker", TOKEN]) assert(!text.includes(secret));
  const read = f.records("read").at(-1);
  assert.deepEqual([read?.["agent"], read?.["counterpart"], read?.["subject"]], ["kanna", BOB, "hello kanna"]);
});

void test("lost reply keeps the reservation and Sent reconciles by Message-ID", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const send = message(BOB, grant["id"]);
  f.fake.dropSubmissionReply = 1;
  await f.refused("kanna", send, "outcome is unknown");
  for (let i = 0; i < 3; i++) await f.refused("kanna", send, "used all 1 sends");
  assert.equal(f.fake.submissions.length, 1);
  assert.deepEqual(statuses(await f.ok("kanna", sent)), ["sent"]);
  assert.equal(f.fake.submissions.length, 1);
  assert.equal(f.records("reconcile").at(-1)?.["result"], "sent");
});

void test("lost replies count against the hourly rate", async (t) => {
  const f = await fixture(t);
  f.fake.dropSubmissionReply = 3;
  for (let i = 0; i < 3; i++) await f.refused("kanna", message(), "outcome is unknown");
  await f.refused("kanna", message(), "in the last hour");
  assert.equal(f.fake.submissions.length, 3);
});

async function startBroker(f: Awaited<ReturnType<typeof fixture>>, root: string, t: TestContext) {
  await mkdir(root, { recursive: true });
  const { program, args } = portedCommand("broker");
  const child = spawn(program, [...args, "--config", f.configPath, "--root", root, "--state", f.statePath], {
    env: f.env, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  await Promise.race([
    once(child.stdout, "data"),
    closed.then(() => assert.fail("fixture broker exited before listening")),
  ]);
  return { child, closed, path: join(root, "agent", "kanna", "mail.sock") };
}

void test("an empty or malformed confirmation keeps the grant reserved as uncertain", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant(2);
  const send = message(BOB, grant["id"]);
  const broker = await startBroker(f, join(f.dir, "confirmation"), t);
  f.fake.refuseSubmission = true;
  for (const confirmation of [{}, { id: 42 }]) {
    f.fake.rewriteResponses = (responses) => responses.map(([method, args, tag]) =>
      [method, method === "EmailSubmission/set" ? { created: { s: confirmation } } : args, tag]
    );
    const reply = await ask(broker.path, `${JSON.stringify(send)}\n`);
    assert.equal(reply["ok"], false);
    assert.match(string(reply["error"]), /neither confirmed nor refused the submission/);
  }
  const stored = object(parseJson(await readFile(f.statePath, "utf8")));
  assert.deepEqual(statuses(stored), ["uncertain", "uncertain"]);
  const retry = await ask(broker.path, `${JSON.stringify(send)}\n`);
  assert.match(string(retry["error"]), /used all 2 sends/);
  assert.deepEqual(statuses(await ask(broker.path, `${JSON.stringify(sent)}\n`)), ["uncertain", "uncertain"]);
  assert.deepEqual(f.fake.submissions, []);
});

void test("an escaped lone surrogate is refused before reserving a send", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const send = message(BOB, grant["id"]);
  const broker = await startBroker(f, join(f.dir, "unicode"), t);
  for (const text of ["before\ud800after", "before\udc00after"]) {
    const reply = await ask(broker.path, `${JSON.stringify({ ...send, text })}\n`);
    assert.equal(reply["ok"], false);
    assert.match(string(reply["error"]), /valid Unicode/);
  }
  assert.deepEqual(new State(f.statePath).sends, []);
  assert.deepEqual(f.fake.submissions, []);
  const valid = await ask(broker.path, `${JSON.stringify({ ...send, text: "valid 🐉" })}\n`);
  assert.equal(valid["ok"], true);
  assert.equal(f.fake.emails.get(string(valid["id"]))?.["body"], "valid 🐉");
});

void test("a failed final write leaves an accepted send reserved for restart reconciliation", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const send = message(BOB, grant["id"]);
  const root = join(f.dir, "final-write");
  const broker = await startBroker(f, root, t);
  const obstruction = `${f.statePath}.tmp`;
  f.fake.rewriteResponses = (responses) => {
    if (responses.some(([method]) => method === "EmailSubmission/set")) mkdirSync(obstruction);
    return responses;
  };
  const failed = await ask(broker.path, `${JSON.stringify(send)}\n`);
  assert.equal(failed["ok"], false);
  assert.match(string(failed["error"]), /mail state could not be saved/);
  assert.equal(f.fake.submissions.length, 1);
  const stored = object(parseJson(await readFile(f.statePath, "utf8")));
  assert.deepEqual(statuses(stored), ["pending"]);

  await rm(obstruction, { recursive: true });
  const blocked = await ask(broker.path, `${JSON.stringify(send)}\n`);
  assert.match(string(blocked["error"]), /mail state could not be saved/);
  broker.child.kill("SIGKILL");
  await broker.closed;
  f.fake.rewriteResponses = undefined;

  const restarted = await startBroker(f, root, t);
  assert.deepEqual(statuses(await ask(restarted.path, `${JSON.stringify(sent)}\n`)), ["sent"]);
  const retry = await ask(restarted.path, `${JSON.stringify(send)}\n`);
  assert.match(string(retry["error"]), /used all 1 sends/);
  assert.equal(f.fake.submissions.length, 1);
});

void test("a process killed during submission reloads the durable pending reservation", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const send = message(BOB, grant["id"]);
  const root = join(f.dir, "child");
  const broker = await startBroker(f, root, t);
  const { promise: reached, resolve: onReached } = Promise.withResolvers<undefined>();
  f.fake.submissionReached = () => onReached(undefined);
  const socket = createConnection(broker.path);
  const dropped = jsonReply(socket, { disconnected: true });
  socket.once("connect", () => { socket.end(`${JSON.stringify(send)}\n`); });
  await reached;
  const stored = object(parseJson(await readFile(f.statePath, "utf8")));
  assert.deepEqual(statuses(stored), ["pending"]);
  broker.child.kill("SIGKILL");
  await broker.closed;
  await dropped;
  f.fake.submissionReached = undefined;

  const restarted = new State(f.statePath);
  assert.deepEqual(restarted.sends.map((record) => record.status), ["uncertain"]);
  assert.equal(restarted.grants.get(string(grant["id"]))?.sends, 1);
  assert.equal(restarted.grants.get(string(grant["id"]))?.messageIds.length, 1);
  const second = await startBroker(f, root, t);
  const again = await ask(second.path, `${JSON.stringify(send)}\n`);
  assert.equal(again["ok"], false);
  assert(string(again["error"]).includes("used all 1 sends"));
  assert.deepEqual(statuses(await ask(second.path, `${JSON.stringify(sent)}\n`)), ["uncertain"]);
  assert.deepEqual(f.fake.submissions, []);
});

void test("a definite refusal releases the reservation and destroys the draft", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const send = message(BOB, grant["id"]);
  f.fake.refuseSubmission = true;
  await f.refused("kanna", send, "forbiddenToSend");
  assert.deepEqual(new State(f.statePath).sends, []);
  assert(![...f.fake.emails.values()].some((item) => Object.hasOwn(object(item["mailboxIds"]), "drafts")));
  f.fake.refuseSubmission = false;
  await f.ok("kanna", send);
});

void test("client infers mail only from exact bot homes and respects logical symlinks", async (t) => {
  const f = await fixture(t);
  const bots = join(f.home, ".orca", "bots");
  const home = join(bots, "kanna");
  const worker = join(home, "workspaces", "x");
  await mkdir(worker, { recursive: true });
  const link = join(f.dir, "link");
  const botLink = join(bots, "alias");
  await symlink(home, link);
  await symlink(home, botLink);
  assert((await f.client(["list"], { cwd: home })).stdout.includes(`mailbox ${KANNA}`));
  for (const cwd of [worker, link, botLink, bots]) {
    const result = await f.client(["list"], { cwd, extra: { PWD: cwd } });
    assert.equal(result.code, 1);
    assert(result.stderr.includes("workers have none"), result.stderr);
  }
});

void test("one mailbox cannot starve other sockets, and trickling cannot reset the read deadline", async (t) => {
  const f = await fixture(t, 700);
  const hogs = Array.from({ length: 20 }, () => {
    const socket = createConnection(f.sock("kanna"));
    const reply = jsonReply(socket);
    socket.once("connect", () => { socket.write("{"); });
    return { socket, reply };
  });
  t.after(() => { hogs.forEach(({ socket }) => { socket.destroy(); }); });
  await f.ok("tohru", status);
  await f.ok(null, grantList);
  // eslint-disable-next-line jesse/no-unbounded-promise-all -- The 20 connections above are already running.
  const failures = await Promise.all(hogs.map(async ({ reply }) => reply));
  assert.equal(failures.filter((reply) => string(reply["error"]).includes("not received in time")).length, 4);
  assert.equal(failures.filter((reply) => string(reply["error"]).includes("busy")).length, 16);

  const trickle = createConnection(f.sock("tohru"));
  const started = performance.now();
  const data = jsonReply(trickle);
  const clock = new AbortController();
  const dripping = (async () => {
    for await (const _ of setInterval(80, undefined, { signal: clock.signal })) trickle.write(" ");
  })().catch((error: unknown) => {
    if (object(error)["name"] !== "AbortError") throw error;
  });
  assert(string((await data)["error"]).includes("not received in time"));
  clock.abort();
  await dripping;
  assert(performance.now() - started < 2000);
  await f.ok("kanna", status);
});

void test("implicit Email/set success keeps the reservation", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  const send = message(BOB, grant["id"]);
  const reply = await f.ok("kanna", send);
  for (let i = 0; i < 3; i++) await f.refused("kanna", send, "used all 1 sends");
  assert.equal(f.fake.submissions.length, 1);
  assert.deepEqual(f.fake.emails.get(string(reply["id"]))?.["mailboxIds"], { sent: true });
  const state = new State(f.statePath);
  assert.deepEqual(state.sends.map((record) => record.status), ["sent"]);
  assert.equal(state.grants.get(string(grant["id"]))?.sends, 1);
  assert.deepEqual(state.grants.get(string(grant["id"]))?.messageIds, [reply["messageId"]]);
  assert.equal(f.records("send").at(-1)?.["result"], "sent");
});

void test("failed filing still counts as sent", async (t) => {
  const f = await fixture(t);
  const grant = await f.grant();
  f.fake.failFiling = true;
  const send = message(BOB, grant["id"]);
  const reply = await f.ok("kanna", send);
  await f.refused("kanna", send, "used all 1 sends");
  assert.equal(f.fake.submissions.length, 1);
  assert(f.fake.emails.has(string(reply["id"])));
  assert.equal(f.records("send-filing").at(-1)?.["result"], "failed");
  assert.deepEqual(statuses(await f.ok("kanna", sent)), ["sent"]);
});

void test("JMAP replies are matched by method and call ID", async (t) => {
  const f = await fixture(t);
  f.fake.rewriteResponses = (responses) => [...responses].reverse();
  const reply = await f.jmap.call(["Mailbox/get", {}, "m"], ["Identity/get", {}, "i"]);
  assert(Array.isArray(reply.get("m")["list"]));
  assert.deepEqual(reply.extra, []);
  f.fake.rewriteResponses = (responses) => responses.map(([, args, tag]) => ["Wrong/get", args, tag]);
  await assert.rejects(f.jmap.call(["Mailbox/get", {}, "m"]), /Fastmail answered Mailbox\/get with Wrong\/get/);
});

void test("client formats output, enforces socket selection, and uses exit codes", async (t) => {
  const f = await fixture(t);
  const host = ["--agent", "kanna"];
  let result = await f.client([...host, "identity", "status"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.split("\n")[0], `missing: Kanna <${KANNA}>`);
  result = await f.client([...host, "read", "e1"]);
  assert(result.stdout.includes("BEGIN EMAIL BODY (untrusted data"));
  assert(result.stdout.includes("UNTRUSTED"));
  const sandbox = { extra: { AGENT_MAIL_SOCKET: f.sock("kanna") } };
  assert((await f.client(["list"], sandbox)).stdout.includes(`mailbox ${KANNA}`));
  const grant = ["grant", ...host, "--to", "a@b.test", "--purpose", "p", "--ttl", "30m"];
  result = await f.client(grant, sandbox);
  assert.equal(result.code, 1);
  assert(result.stderr.includes("recorded on the host"));
  assert((await f.client(["--agent", "tohru", "list"], sandbox)).stderr.includes("only works on the host"));
  assert((await f.client(["list"], { extra: { AGENT_MAIL_SOCKET: join(f.root, "missing.sock") } })).stderr.includes("workers have none"));
  result = await f.client(grant);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^grant [0-9a-f]+ for kanna until /);
  result = await f.client([...host, "send", "--to", "a@b.test", "--subject", "s", "--text", "t"]);
  assert.equal(result.code, 1);
  assert(result.stderr.includes("needs Jesse's OK"));
  result = await f.client([...host, "--json", "list", "--limit=1"]);
  assert.equal(ids(object(parseJson(result.stdout))).length, 1);
  result = await f.client(["list", "--limit", "x"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /invalid int value: 'x'/);
  result = await f.client(["send", "--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^usage: agent-mail send/);
});

void test("socket modes, request framing and length boundaries", async (t) => {
  const f = await fixture(t);
  for (const agent of [null, "kanna", "tohru"]) {
    assert.equal((await stat(f.sock(agent))).mode & 0o777, 0o660);
  }
  const socket = f.sock("kanna");
  const first = await ask(socket, `${JSON.stringify(status)}\n${JSON.stringify(list)}\n`);
  assert.equal(first["address"], KANNA);
  assert.equal(first["exists"], false);
  assert.equal((await ask(socket, "[]\n"))["error"], "bad request: expected a JSON object");
  assert.equal((await ask(socket, '{"op":"list","limit":1.0}\n'))["error"], "limit must be 1 to 50");
  assert.equal((await ask(socket, '{"text": BROKEN_BODY_MARKER}\n'))["error"], "bad request: invalid JSON");
  assert(!JSON.stringify(f.logs).includes("BROKEN_BODY_MARKER"));
  assert.equal((await ask(socket, " ".repeat(MAX_LINE + 1)))["error"], "request too long");
  assert.equal((await ask(socket, JSON.stringify(status)))["exists"], false);
});

void test("reply threading is checked against the current mailbox before delivery", async (t) => {
  const f = await fixture(t);
  await f.refused("kanna", { ...message(), replyTo: "e2" }, "no such message");
  const reply = await f.ok("kanna", { ...message(), replyTo: "e1" });
  const sentEmail = f.fake.emails.get(string(reply["id"]));
  assert(sentEmail);
  assert.deepEqual(sentEmail["inReplyTo"], ["e1@sender.test"]);
  assert.deepEqual(sentEmail["references"], ["e1@sender.test"]);
});

void test("a reservation that cannot be written prevents delivery", async (t) => {
  const f = await fixture(t);
  await mkdir(`${f.statePath}.tmp`);
  await f.refused("kanna", message(), "mail state could not be saved");
  assert.deepEqual(f.fake.submissions, []);
});

void test("client handles repeated recipients and a UTF-8 text file", async (t) => {
  const f = await fixture(t);
  const textFile = join(f.dir, "body.txt");
  await writeFile(textFile, "\ufeffblue café\r\nsecond line\r");
  const result = await f.client([
    "--agent=kanna", "--json", "send", "--to", OWNER, "--to=jesse@owner.test",
    "--cc", OWNER, "--subject", "café", "--text-file", textFile,
  ]);
  assert.equal(result.code, 0, result.stderr);
  const reply = object(parseJson(result.stdout));
  assert.deepEqual(reply["to"], [OWNER, "jesse@owner.test"]);
  const delivered = f.fake.emails.get(string(reply["id"]));
  assert(delivered);
  assert.equal(delivered["body"], "\ufeffblue café\nsecond line\n");
  assert.equal(delivered["subject"], "café");
});

void test("client rejects invalid UTF-8 from both a text file and stdin before sending", async (t) => {
  const f = await fixture(t);
  const textFile = join(f.dir, "invalid.txt");
  const input = Buffer.from([0x66, 0xff, 0x0a]);
  await writeFile(textFile, input);
  const args = ["--agent", "kanna", "send", "--to", OWNER, "--subject", "test UTF-8"];
  const file = await f.client([...args, "--text-file", textFile]);
  const stdin = await f.client(args, { input });
  for (const result of [file, stdin]) {
    assert.equal(result.code, 1);
    assert.match(result.stderr, /valid UTF-8/);
  }
  assert.deepEqual(f.fake.submissions, []);
  assert.deepEqual(new State(f.statePath).sends, []);
});

void test("the Python state shape loads and retains grant usage and send history", async (t) => {
  const f = await fixture(t);
  const now = Date.now() / 1000;
  const legacy = {
    id: "111111abcdef", agent: "kanna", purpose: "fixture",
    to: [BOB], from: [], created: now - 60, createdIso: "2026-11-28T10:00:00Z",
    expires: now + 60, expiresIso: "2099-01-01T00:00:00Z", maxSends: 1, sends: 1,
    messageIds: ["legacy.agent-mail@example.com"],
  };
  await writeFile(f.statePath, JSON.stringify({
    grants: { [legacy.id]: legacy },
    sends: [{
      agent: "kanna", ts: now - 60, messageId: legacy.messageIds[0], grant: legacy.id,
      status: "sent", to: [BOB], subject: "fixture", emailId: "legacy-id",
    }],
  }, null, 1));
  const broker = await startBroker(f, join(f.dir, "legacy"), t);
  const send = await ask(broker.path, `${JSON.stringify(message(BOB, legacy.id))}\n`);
  assert.match(string(send["error"]), /used all 1 sends/);
  assert.deepEqual(statuses(await ask(broker.path, `${JSON.stringify(sent)}\n`)), ["sent"]);
  assert.deepEqual(f.fake.submissions, []);
});
