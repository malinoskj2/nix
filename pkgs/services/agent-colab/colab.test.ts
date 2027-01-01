import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeGoogle, processesWith, until } from "./fake-google.ts";
import { Frames } from "./frames.ts";
import { distinctPaths, object, safePath, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

const BROKER = process.env["COLAB_TEST_BROKER"] ?? "";
const CLIENT = process.env["COLAB_TEST_CLIENT"] ?? "";
const LOGIN = process.env["COLAB_TEST_LOGIN"] ?? "";
const PACE = 0.02;
const SECRETS = ["fake-client-secret", "fake-refresh-token", "access-token-of-the-fake", "proxy-token-of-the-fake"];
const login = (refresh = "fake-refresh-token"): string => JSON.stringify({ client_id: "fake-client", client_secret: "fake-client-secret", refresh_token: refresh, token_uri: "http://127.0.0.1:9/evil" });

interface Outcome {
  code: number;
  out: string;
  err: string;
}

class World {
  readonly root = mkdtempSync(join(tmpdir(), "colab-"));
  readonly google = new FakeGoogle(this.root);
  readonly socket = join(this.root, "c.sock");
  readonly state = join(this.root, "state");
  readonly login = join(this.root, "login.json");
  journal = "";
  private broker: ChildProcess | null = null;

  static async open(t: TestContext, { config = {}, start = true, setup = () => undefined }: { config?: JsonObject; start?: boolean; setup?: (world: World) => void } = {}): Promise<World> {
    const world = new World();
    await world.google.start();
    mkdirSync(world.state);
    writeFileSync(world.login, login());
    writeFileSync(join(world.root, "config.json"), JSON.stringify({
      loginFile: world.login, project: "fake-project", apiUrl: world.google.url, notebookUrl: world.google.url, tokenUrl: `${world.google.url}/token`,
      machineHosts: [], gpus: { L4: 3, G4: 6, A100: 10 }, unitsPerDay: 15, pace: PACE, ...config,
    }));
    setup(world);
    if (start) await world.start();
    t.after(async () => {
      await world.kill();
      world.google.stop();
      rmSync(world.root, { recursive: true, force: true, maxRetries: 5 });
      for (const secret of SECRETS) assert.ok(!world.journal.includes(secret), `the journal holds ${secret}`);
    });
    return world;
  }

  async start(): Promise<void> {
    const broker = spawn(process.execPath, ["--jitless", BROKER, "--config", join(this.root, "config.json"), "--socket", this.socket, "--state", this.state], { stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [broker.stdout, broker.stderr]) {
      stream.on("data", (text: Buffer) => {
        this.journal += text.toString();
      });
    }
    this.broker = broker;
    const before = this.journal.length;
    await until("the broker starts", () => this.journal.slice(before).includes('"event":"start"'));
  }

  async kill(): Promise<void> {
    const { broker } = this;
    if (broker === null || broker.exitCode !== null || broker.signalCode !== null) return;
    broker.kill("SIGKILL");
    await once(broker, "exit");
  }

  run(...args: string[]): Promise<Outcome> {
    return new Promise((resolve) => {
      const env = { ...process.env, AGENT_COLAB_SOCKET: this.socket, AGENT_COLAB_POLL_MS: "50" };
      execFile(CLIENT, args, { cwd: this.root, env }, (error, out, err) => {
        for (const secret of SECRETS) assert.ok(!(out + err).includes(secret), `a client got ${secret}`);
        resolve({ code: error === null ? 0 : Number(error.code), out, err });
      });
    });
  }

  async submit(command: string, ...options: string[]): Promise<string> {
    const { code, out, err } = await this.run("submit", "--run", command, ...options);
    assert.equal(code, 0, err);
    return out.trim();
  }

  async json(...args: string[]): Promise<JsonObject> {
    const { out, err } = await this.run(...args, "--json");
    assert.notEqual(out, "", err);
    return object(JSON.parse(out));
  }

  async finished(id: string): Promise<JsonObject> {
    return this.json("wait", id, "--timeout", "30");
  }

  running(id: string, phase = "run"): Promise<unknown> {
    return until(`${id} is in phase ${phase}`, async () => (await this.json("status", id))["phase"] === phase);
  }

  folder(name: string, files: Record<string, string>): string {
    const folder = join(this.root, name);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    return folder;
  }

  async raw(request: JsonObject): Promise<{ reply: JsonObject; frames: Frames; close: () => void }> {
    const socket = createConnection({ path: this.socket });
    await once(socket, "connect");
    const frames = new Frames(socket, "the broker");
    await frames.say(request);
    return {
      reply: await frames.line(), frames,
      close: () => {
        socket.destroy();
      },
    };
  }

  lines(event: string): JsonObject[] {
    return this.journal.split("\n").filter((line) => line.startsWith("{") && line.endsWith("}")).map((line) => object(JSON.parse(line))).filter((line) => line["event"] === event);
  }

  ledger(): JsonObject[] {
    return readFileSync(join(this.state, "ledger.jsonl"), "utf8").trim().split("\n").map((line) => object(JSON.parse(line)));
  }

  gone(): Promise<unknown> {
    return until("the machine is deleted", () => this.google.ours().length === 0 && object(JSON.parse(readFileSync(join(this.state, "state.json"), "utf8")))["machines"]?.toString() === "");
  }
}

const text = (...path: string[]): string => readFileSync(join(...path), "utf8");

void describe("the Colab broker", { concurrency: 6 }, () => {
  void it("runs jobs in order on one machine and sets it up once", async (t) => {
    const world = await World.open(t);
    const weights = randomBytes(17 * 1024 * 1024);
    writeFileSync(join(world.root, "weights.bin"), weights);
    const code = world.folder("code", {
      "setup.sh": 'echo setting up; until [ -e "$COLAB_FILES/model/weights.bin" ]; do sleep 0.02; done; echo $COLAB_GPU >> /tmp/none 2>/dev/null; echo once >> setups',
      "run.sh": 'echo "working on $COLAB_GPU"; mkdir "$COLAB_OUT/deep"; cp "$COLAB_INPUT/in.txt" "$COLAB_OUT/deep/in.txt"; cp "$COLAB_SETTINGS" "$COLAB_OUT/settings.json"; cp setups "$COLAB_OUT/"; date +%s%N > "$COLAB_OUT/time"; sha256sum < "$COLAB_FILES/model/weights.bin" > "$COLAB_OUT/sum"; : > "$COLAB_OUT/empty"',
      ".git/secret": "never packed",
    });
    const options = ["--code", code, "--setup", "bash setup.sh", "--file", `model/weights.bin=${join(world.root, "weights.bin")}`];
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const input = world.folder(`input${n}`, { "in.txt": `input ${n}` });
      ids.push(await world.submit("bash run.sh", ...options, "--input", input, "--settings", `{"seed":${n}}`, "--name", `job ${n}`));
    }
    const times: bigint[] = [];
    for (const [i, id] of ids.entries()) {
      const job = await world.finished(id);
      assert.equal(job["state"], "done", JSON.stringify(job));
      const { code: exit, out } = await world.run("result", id);
      assert.equal(exit, 0);
      const folder = join(world.root, ".tmp/colab", id);
      assert.match(out, new RegExp(`result: ${folder}`));
      assert.equal(text(folder, "out/deep/in.txt"), `input ${i + 1}`);
      assert.deepEqual(JSON.parse(text(folder, "out/settings.json")), { seed: i + 1 });
      assert.equal(text(folder, "out/setups"), "once\n");
      assert.equal(text(folder, "out/empty"), "");
      assert.ok(text(folder, "out/sum").startsWith(createHash("sha256").update(weights).digest("hex")));
      assert.equal(text(folder, "job.log"), "working on L4\n");
      const report = object(JSON.parse(text(folder, "job.json")));
      assert.equal(report["gpu"], "L4");
      assert.ok(typeof report["units"] === "number");
      times.push(BigInt(text(folder, "out/time").trim()));
    }
    assert.ok(times.every((time, i) => i === 0 || time > (times[i - 1] ?? 0n)));
    assert.equal(world.google.count("create"), 1);
    assert.equal(world.google.count("execute"), 1);
    assert.equal((await world.run("result", ids[0] ?? "")).code, 1, "an existing folder is never overwritten");
    await world.gone();
    const ledger = await until("the machine is in the ledger", () => (world.ledger().length > 3 ? world.ledger() : null));
    assert.deepEqual(ledger.map(({ type }) => type), ["job", "job", "job", "machine"]);
    assert.equal(ledger[3]?.["jobs"], 3);
    assert.ok(Number(ledger[3]?.["units"]) >= 0);
    const status = await world.json("status");
    assert.equal(status["machine"], null);
    assert.equal(status["problem"], null);
  });

  void it("uploads a file once and never hands it to someone who only knows its hash", async (t) => {
    const world = await World.open(t);
    writeFileSync(join(world.root, "gated.bin"), "gated model");
    await world.finished(await world.submit("true", "--file", `gated.bin=${join(world.root, "gated.bin")}`));
    const sha256 = createHash("sha256").update("gated model").digest("hex");
    const job = { run: "cp $COLAB_FILES/x $COLAB_OUT", files: [{ name: "x", sha256, size: 11 }], gpus: ["L4"], limit: 1 };
    const { reply, frames, close } = await world.raw({ op: "submit", job });
    assert.deepEqual([reply["need"], reply["prove"]], [[], [sha256]]);
    await frames.say({ proofs: { [sha256]: sha256 } });
    assert.match(string((await frames.line())["error"]), /doesn't have a file/);
    close();
    assert.equal((await world.run("submit", "--run", "true", "--file", `x=${join(world.root, "gated.bin")}`)).code, 0);
  });

  void it("continues with the same machine after a restart in the middle of a job", async (t) => {
    const world = await World.open(t);
    const go = join(world.root, "go");
    const first = await world.submit(`echo started; until [ -e ${go} ]; do sleep 0.02; done; echo finished > "$COLAB_OUT/done"; date +%N > "$COLAB_OUT/$RANDOM"`);
    const second = await world.submit(`echo started; until [ -e ${go} ]; do sleep 0.02; done; echo finished > "$COLAB_OUT/done"; date +%N > "$COLAB_OUT/$RANDOM"`);
    await world.running(first);
    const machine = world.google.ours()[0]?.id;
    await world.kill();
    await world.start();
    await world.running(first);
    await world.kill();
    writeFileSync(go, "");
    await world.start();
    for (const id of [first, second]) {
      const job = await world.finished(id);
      assert.equal(job["state"], "done", JSON.stringify(job));
      assert.equal((job["outputs"] as unknown[]).length, 2, "the job ran once");
    }
    assert.equal(world.google.count("create"), 1);
    assert.equal(world.google.count("execute"), 1);
    assert.equal(world.google.ours()[0]?.id, machine);
    await world.gone();
  });

  void it("never starts a second machine when it stops while one is being created", async (t) => {
    const world = await World.open(t, { setup: ({ google }) => { google.bootMs = 1500; } });
    const id = await world.submit("true");
    await until("Google starts one", () => world.google.count("create") === 1);
    await until("the broker knows its operation", () => text(world.state, "state.json").includes("operations/"));
    await world.kill();
    await world.start();
    assert.equal((await world.finished(id))["state"], "done");
    assert.equal(world.google.count("create"), 1);
    assert.equal(world.google.mostAtOnce, 1);
  });

  void it("deletes a machine whose creation was never answered", async (t) => {
    const world = await World.open(t, { setup: ({ google }) => { google.dropAnswers = 1000; google.bootMs = 700; } });
    const id = await world.submit("true");
    await until("Google starts one", () => world.google.ours().length === 1);
    world.google.dropAnswers = 0;
    assert.equal((await world.finished(id))["state"], "done");
    assert.equal(world.google.mostAtOnce, 1);
    await world.gone();
  });

  void it("stops a stuck job at its limit and goes on with the next", async (t) => {
    const world = await World.open(t);
    const code = world.folder("code", { "run.sh": 'if [ "$(cat "$COLAB_SETTINGS")" = "{}" ]; then echo fine > "$COLAB_OUT/x"; else echo half > "$COLAB_OUT/half"; setsid sleep 987 & sleep 987; fi' });
    const stuck = await world.submit("bash run.sh", "--code", code, "--settings", '{"hang":1}', "--limit", "0.5");
    const next = await world.submit("bash run.sh", "--code", code);
    const job = await world.finished(stuck);
    assert.deepEqual([job["state"], job["reason"]], ["failed", "TIME_LIMIT"]);
    assert.equal((await world.run("result", stuck)).code, 4);
    assert.equal(text(world.root, ".tmp/colab", stuck, "out/half"), "half\n");
    assert.equal((await world.finished(next))["state"], "done");
    assert.equal(world.google.count("create"), 1, "the machine is still good");
    assert.deepEqual(processesWith(`FAKE_MACHINE=${world.google.ours()[0]?.id ?? ""}`).filter(({ command }) => command.includes("sleep 987")), []);
  });

  void it("gives different code a clean machine", async (t) => {
    const world = await World.open(t);
    const first = await world.submit('echo mine > /dev/null; echo secret > left; ls > "$COLAB_OUT/ls"');
    const second = await world.submit('ls > "$COLAB_OUT/ls"');
    assert.equal((await world.finished(first))["state"], "done");
    assert.equal((await world.finished(second))["state"], "done");
    await world.run("result", second);
    assert.equal(text(world.root, ".tmp/colab", second, "out/ls"), "");
    assert.equal(world.google.count("create"), 2);
    assert.equal(world.google.mostAtOnce, 1);
  });

  void it("cancels a waiting and a running job", async (t) => {
    const world = await World.open(t);
    const code = world.folder("code", { "run.sh": '[ "$(cat "$COLAB_SETTINGS")" = "{}" ] || sleep 986' });
    const running = await world.submit("bash run.sh", "--code", code, "--settings", '{"hang":1}');
    const waiting = await world.submit("bash run.sh", "--code", code, "--settings", '{"hang":2}');
    const last = await world.submit("bash run.sh", "--code", code);
    await world.running(running);
    assert.equal((await world.json("cancel", waiting))["state"], "cancelled");
    await world.run("cancel", running);
    assert.equal((await world.finished(running))["state"], "cancelled");
    assert.equal((await world.run("wait", running)).code, 4);
    assert.equal((await world.finished(last))["state"], "done");
    assert.equal(world.google.count("create"), 1);
    assert.equal((await world.run("cancel", last)).code, 1);
    assert.equal(world.ledger().filter(({ id }) => id === running).length, 1);
  });

  void it("cancels a job while its machine is being created, and finishes setup files sent after a restart", async (t) => {
    const world = await World.open(t, { setup: ({ google }) => { google.bootMs = 600; } });
    const early = await world.submit("true");
    await until("Google starts one", () => world.google.count("create") === 1);
    assert.equal((await world.json("cancel", early))["state"], "cancelled");
    await world.gone();
    assert.equal((await world.json("status", early))["state"], "cancelled");
    writeFileSync(join(world.root, "late.bin"), randomBytes(1000));
    let blocked = true;
    world.google.tamper = (file, data) => blocked && file.endsWith("status.json") ? Buffer.from(JSON.stringify({ ...object(JSON.parse(data.toString())), need: [] })) : data;
    const late = await world.submit("true", "--file", `late.bin=${join(world.root, "late.bin")}`, "--setup", 'until [ -e "$COLAB_FILES/late.bin" ]; do sleep 0.02; done');
    await world.running(late, "setup");
    await world.kill();
    blocked = false;
    await world.start();
    assert.equal((await world.finished(late))["state"], "done");
    assert.equal(world.google.count("create"), 2);
  });

  void it("sends only the missing parts of a file after a restart, and all of it when the machine's parts are wrong", async (t) => {
    const world = await World.open(t);
    const big = randomBytes(5 * 16 * 1024 * 1024 + 1000);
    writeFileSync(join(world.root, "big.bin"), big);
    const { google } = world;
    const parts = (): string[] => google.written.map((file) => /blobs\/[\da-f-]+\.(\d+)$/.exec(file)?.[1] ?? "").filter((index) => index !== "");
    google.stall = (file) => /blobs\/.*\.[34]$/.test(file);
    const job = await world.submit('sha256sum < "$COLAB_FILES/big.bin" > "$COLAB_OUT/sum"', "--file", `big.bin=${join(world.root, "big.bin")}`);
    await until("four parts are there", () => parts().length === 4);
    assert.deepEqual(parts().toSorted(), ["0", "1", "2", "5"]);
    const [machine] = google.ours();
    assert.ok(machine !== undefined);
    const status = join(machine.root, "content/colab-job/status.json");
    await until("the machine reports them", () => object((object(JSON.parse(text(status)))["need"] as unknown[])[0])["have"]?.toString() === "0,1,2,5");
    await world.kill();
    google.stall = () => false;
    const ticket = string(object((object(JSON.parse(text(status)))["need"] as unknown[])[0])["ticket"]);
    writeFileSync(join(machine.root, `content/colab-job/blobs/${ticket}.1`), randomBytes(16 * 1024 * 1024));
    await world.start();
    const finished = await world.finished(job);
    assert.equal(finished["state"], "done", JSON.stringify(finished));
    assert.deepEqual(parts().slice(4, 6).toSorted(), ["3", "4"]);
    assert.deepEqual(parts().slice(6).toSorted(), ["0", "1", "2", "3", "4", "5"]);
    assert.match(world.journal, /"event":"upload".*"parts":2,"skipped":4/);
    assert.equal(google.count("create"), 1);
  });

  void it("reports a deletion Google hasn't confirmed, retries it and starts nothing meanwhile", async (t) => {
    const world = await World.open(t);
    world.google.add("jesses-own", "A100");
    world.google.keepListed = true;
    await world.finished(await world.submit("true"));
    const next = await world.submit("false || true");
    const status = await until("the problem shows", async () => {
      const now = await world.json("status");
      return now["problem"] === null ? null : now;
    });
    assert.match(string(object(status["problem"])["text"]), /may still be running and costing units/);
    assert.equal(object(status["machine"])["state"], "deleting");
    assert.match((await world.run("status")).out, /PROBLEM since/);
    await world.kill();
    await world.start();
    assert.equal(world.google.count("create"), 1);
    assert.equal((await world.json("status", next))["state"], "waiting");
    world.google.keepListed = false;
    world.google.failDeletes = 3;
    assert.equal((await world.finished(next))["state"], "done");
    await world.gone();
    assert.equal((await world.json("status"))["problem"], null);
    assert.ok(world.google.live.has("jesses-own"));
    assert.ok(!world.google.log.includes("delete jesses-own"));
  });

  void it("starts nothing once the daily units are used up", async (t) => {
    const now = Date.now();
    const session = (day: number): JsonObject => ({ id: "old", opened: now - day * 86400_000 - 1000, closed: now - day * 86400_000, hourly: 60_000 });
    const world = await World.open(t, {
      setup: ({ state }) => {
        writeFileSync(join(state, "state.json"), JSON.stringify({ version: 1, next: 1, jobs: [], machines: [], sessions: [session(1)] }));
      },
    });
    const id = await world.submit("sleep 985");
    await world.running(id);
    const waiting = await world.submit("true");
    await world.kill();
    const state = object(JSON.parse(text(world.state, "state.json")));
    (state["sessions"] as JsonObject[]).push(session(0));
    writeFileSync(join(world.state, "state.json"), JSON.stringify(state));
    await world.start();
    const refused = await world.run("submit", "--run", "true");
    assert.equal(refused.code, 1);
    assert.match(refused.err, /15 compute units are used up/);
    assert.equal((await world.json("status", id))["state"], "running", "a running job goes on");
    await world.run("cancel", id);
    await world.gone();
    assert.match(string((await until("it says why", async () => {
      const job = await world.json("status", waiting);
      return string(job["note"]).includes("units") ? job : null;
    }))["note"]), /after 00:00 UTC/);
    assert.equal(world.google.count("create"), 1);
  });

  void it("holds and refuses nothing for units without a limit, and still counts them", async (t) => {
    const now = Date.now();
    const world = await World.open(t, {
      config: { unitsPerDay: null },
      setup: ({ state }) => {
        writeFileSync(join(state, "state.json"), JSON.stringify({
          version: 1, next: 1, jobs: [], machines: [], sessions: [{ id: "old", opened: now - 1000, closed: now, hourly: 3_600_000 }],
        }));
      },
    });
    assert.equal((await world.finished(await world.submit("true")))["state"], "done");
    await world.gone();
    const { units, cap } = object((await world.json("status"))["today"]);
    assert.ok(Number(units) > 0);
    assert.equal(cap, null);
    assert.match((await world.run("status")).out, /^[\d.]+ compute units used today, 100 left on the account\n/);
    assert.ok(world.ledger().some((line) => line["type"] === "machine" && typeof line["units"] === "number"));
  });

  void it("fails a job at once when the account is out of units", async (t) => {
    const world = await World.open(t, { config: { unitsPerDay: null } });
    for (const [refusal, balance] of [
      [{ reason: "SOMETHING_NEW", message: "You have no compute units available" }, 100],
      [{ reason: "NO_RUNTIMES", message: "refused" }, 0],
    ] as const) {
      Object.assign(world.google, { refusal, balance });
      const before = world.google.count("create");
      const { code, out } = await world.run("wait", await world.submit("true"), "--timeout", "30");
      assert.equal(code, 4);
      assert.match(out, /NO_UNITS, the Colab account is out of compute units \((?:100|0) left\)/);
      assert.equal(world.google.count("create"), before + 3, "one request for each GPU");
    }
    assert.match((await world.run("status")).out, /, 0 left on the account/);
    Object.assign(world.google, { refusal: null, balance: 100 });
    assert.equal((await world.finished(await world.submit("true")))["state"], "done");
  });

  void it("gives up on a refusal it doesn't know", async (t) => {
    const world = await World.open(t, { config: { pace: 0.008 } });
    world.google.refusal = { reason: "SOMETHING_NEW", message: "not today" };
    const job = await world.json("wait", await world.submit("true", "--gpu", "G4"), "--timeout", "60");
    assert.deepEqual([job["state"], job["reason"]], ["failed", "NO_GPU"]);
    assert.match(string(job["error"]), /SOMETHING_NEW not today/);
  });

  void it("refuses hostile result names and sizes", async (t) => {
    const world = await World.open(t);
    const code = world.folder("code", { "run.sh": 'echo x > "$COLAB_OUT/x"; [ "$(cat "$COLAB_SETTINGS")" != "{}" ] || echo x > "$COLAB_OUT/bad name"' });
    const named = await world.finished(await world.submit("bash run.sh", "--code", code));
    assert.deepEqual([named["state"], named["reason"]], ["failed", "BAD_OUTPUT"]);
    const good = { path: "x", sha256: createHash("sha256").update("x\n").digest("hex"), size: 2 };
    const hostile: JsonObject[][] = [
      [{ ...good, path: "../../../../escape" }],
      [{ ...good, path: "/etc/passwd" }],
      [{ ...good, path: "a/../../b" }],
      [{ ...good, path: ".ssh/authorized_keys" }],
      [{ ...good, path: "a\0b" }],
      [{ ...good, size: 3 * 1024 ** 3 }],
      [{ ...good, size: -1 }],
      [{ ...good, size: 1.5 }],
      [{ ...good, size: 3 }],
      [good, good],
      [good, { ...good, path: "x/y" }],
      Array.from({ length: 65 }, (_, i) => ({ ...good, path: `x${i}` })),
      [{ ...good, sha256: "0".repeat(64) }],
      [{ ...good, sha256: "../../state.json" }],
    ];
    for (const [i, files] of hostile.entries()) {
      world.google.tamper = (file, data) => {
        if (!file.endsWith("status.json")) return data;
        const status = object(JSON.parse(data.toString()));
        const job = object(status["job"]);
        return job["phase"] === "done" ? Buffer.from(JSON.stringify({ ...status, job: { ...job, files } })) : data;
      };
      const id = await world.submit("bash run.sh", "--code", code, "--settings", `{"n":${i}}`);
      const job = await world.finished(id);
      assert.deepEqual([job["state"], job["reason"]], ["failed", "BAD_OUTPUT"], JSON.stringify(files[0]));
      assert.deepEqual(job["outputs"], []);
    }
    assert.ok([...world.google.paths].every((path) => path.startsWith("/content/colab-job")), "every path on the machine is the broker's");
    world.google.tamper = (_, data) => data;
    assert.equal((await world.finished(await world.submit("bash run.sh", "--code", code, "--settings", '{"n":99}')))["state"], "done");
  });

  void it("gives a machine only the files of its own job", async (t) => {
    const world = await World.open(t);
    writeFileSync(join(world.root, "private.bin"), "private to the second job");
    const first = await world.submit("sleep 984");
    await world.submit("true", "--file", `p=${join(world.root, "private.bin")}`);
    const ticket = "11111111-1111-1111-1111-111111111111";
    const sha256 = createHash("sha256").update("private to the second job").digest("hex");
    world.google.tamper = (file, data) => file.endsWith("status.json")
      ? Buffer.from(JSON.stringify({ ...object(JSON.parse(data.toString())), need: [{ ticket, sha256 }, { ticket: "../../x", sha256 }, { ticket, sha256: "../../state.json" }, null] })) : data;
    await world.running(first);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual([...world.google.paths].filter((path) => path.includes(ticket) || path.includes("..")), []);
  });

  void it("moves on to the next GPU when one is taken or too small", async (t) => {
    const world = await World.open(t);
    world.google.refuse.add("L4");
    const id = await world.submit('[ "$COLAB_GPU" = A100 ] || exit 99; echo $COLAB_GPU > "$COLAB_OUT/gpu"');
    const job = await world.finished(id);
    assert.deepEqual([job["state"], job["gpu"]], ["done", "A100"]);
    assert.deepEqual(world.google.log.filter((line) => line.startsWith("create")), ["create L4", "create G4", "create L4", "create A100"]);
    assert.equal(world.google.mostAtOnce, 1);
    const small = await world.finished(await world.submit("exit 99", "--gpu", "G4"));
    assert.deepEqual([small["state"], small["reason"]], ["failed", "GPU_TOO_SMALL"]);
  });

  void it("waits while no GPU is free, then gives up on that job only", async (t) => {
    const world = await World.open(t, { config: { pace: 0.008 } });
    world.google.full = true;
    const id = await world.submit("true", "--gpu", "G4");
    await until("it says why", async () => string((await world.json("status", id))["note"]).includes("isn't the broker's"));
    world.google.refuse.add("G4");
    world.google.full = false;
    const next = await world.submit("echo other", "--gpu", "L4");
    const job = await world.json("wait", id, "--timeout", "60");
    assert.deepEqual([job["state"], job["reason"]], ["failed", "NO_GPU"]);
    assert.equal((await world.finished(next))["state"], "done");
  });

  void it("reports a failed setup and a failed run with their logs", async (t) => {
    const world = await World.open(t);
    const setup = await world.submit("true", "--setup", "echo no weights; exit 3");
    const run = await world.submit("echo broken; echo kept > $COLAB_OUT/partial; exit 5");
    const broken = await world.finished(setup);
    assert.deepEqual([broken["state"], broken["reason"]], ["failed", "SETUP_FAILED"]);
    await world.run("result", setup);
    assert.equal(text(world.root, ".tmp/colab", setup, "job.log"), "no weights\n");
    const failed = await world.finished(run);
    assert.deepEqual([failed["reason"], failed["exitCode"]], ["RUN_FAILED", 5]);
    await world.run("result", run);
    assert.equal(text(world.root, ".tmp/colab", run, "job.log"), "broken\n");
    assert.equal(text(world.root, ".tmp/colab", run, "out/partial"), "kept\n");
  });

  void it("tries a job once more when its machine disappears", async (t) => {
    const world = await World.open(t);
    const id = await world.submit("sleep 0.6");
    await world.running(id);
    const [machine] = world.google.ours();
    world.google.end(machine?.id ?? "");
    assert.equal((await world.finished(id))["state"], "done");
    assert.equal(world.google.count("create"), 2);
    const twice = await world.submit("sleep 983");
    for (let i = 0; i < 2; i++) {
      await world.running(twice);
      world.google.end(world.google.ours()[0]?.id ?? "");
      await until("the broker notices", async () => (await world.json("status", twice))["phase"] !== "run");
    }
    assert.equal((await world.finished(twice))["reason"], "MACHINE_LOST");
  });

  void it("lets the machine release itself when the broker stays away", async (t) => {
    const world = await World.open(t);
    await world.running(await world.submit("sleep 982"));
    await world.kill();
    await until("the machine releases itself", () => world.google.count("self-release") === 1);
    assert.equal(world.google.ours().length, 0);
  });

  void it("keeps a connection to a machine in use, across drops, a dead kernel and a restart", async (t) => {
    const world = await World.open(t, { setup: ({ google: fake }) => { fake.reclaimMs = 1500; } });
    const { google } = world;
    const command = `until [ -e ${world.root}/go$(tr -dc 0-9 < "$COLAB_SETTINGS") ]; do sleep 0.02; done`;
    const [first, second] = [await world.submit(command, "--settings", '{"n":1}'), await world.submit(command, "--settings", '{"n":2}')];
    await world.running(first);
    const id = google.ours()[0]?.id ?? "";
    const connected = (times: number): Promise<unknown> => until(`connection ${times}`, () => google.count("connect") === times && google.connections(id).length === 1);
    await sleep(2500);
    await connected(1);
    for (const socket of google.connections(id)) socket.destroy();
    await connected(2);
    google.killKernels(id);
    await connected(3);
    assert.equal(google.count("execute"), 2);
    await world.kill();
    await world.start();
    await connected(4);
    writeFileSync(join(world.root, "go1"), "");
    assert.equal((await world.finished(first))["state"], "done");
    await world.running(second);
    // Longer than the ten minutes after which the machine releases itself.
    await sleep(700_000 * PACE);
    await connected(4);
    writeFileSync(join(world.root, "go2"), "");
    assert.equal((await world.finished(second))["state"], "done");
    await world.gone();
    for (const event of ["reclaim", "self-release"]) assert.equal(google.count(event), 0, event);
    assert.equal(google.count("create"), 1);
    assert.equal(google.count("execute"), 2);
    assert.equal(world.lines("kernel").filter(({ state }) => state === "dropped").length, 2);
    assert.match(string(world.lines("close")[0]?.["said"]), /^\d{4}-.*Z (?:run|ready|done)$/);
  });

  void it("records that a machine released itself, and tells it from one Colab took", async (t) => {
    const released = await World.open(t, { config: { pace: 0.008 } });
    await released.running(await released.submit("sleep 981"));
    released.google.stall = (file) => file.endsWith("/lease");
    await until("the broker notices", () => released.lines("close").length > 0);
    assert.equal(released.google.count("self-release"), 1);
    assert.match(string(released.lines("releasing")[0]?.["said"]), /Z releasing lease$/);
    assert.match(string(released.lines("close")[0]?.["said"]), / releas/);
    const taken = await World.open(t, { config: { pace: 0.008 } });
    await taken.running(await taken.submit("echo colab-job 2026-01-01T00:00:00Z releasing lease; sleep 980"));
    await sleep(500);
    taken.google.end(taken.google.ours()[0]?.id ?? "");
    await until("the broker notices", () => taken.lines("close").length > 0);
    assert.equal(taken.lines("releasing").length, 0);
    assert.match(string(taken.lines("close")[0]?.["said"]), / run$/);
  });

  void it("uses a new login, survives a missing one and never follows a link", async (t) => {
    const world = await World.open(t, { setup: ({ login: file }) => { rmSync(file); } });
    const id = await world.submit("true");
    await until("it says why", async () => string((await world.json("status", id))["note"]).includes("no Colab sign-in"));
    assert.equal((await world.json("status"))["signedIn"], false);
    writeFileSync(join(world.root, "elsewhere"), login("linked"));
    symlinkSync(join(world.root, "elsewhere"), world.login);
    assert.equal((await world.json("status"))["signedIn"], false);
    rmSync(world.login);
    writeFileSync(world.login, login());
    assert.equal((await world.finished(id))["state"], "done");
    writeFileSync(world.login, login("fake-refresh-token-2"));
    assert.equal((await world.finished(await world.submit("echo 2")))["state"], "done");
    assert.deepEqual(world.google.refreshTokens, ["fake-refresh-token", "fake-refresh-token-2"]);
  });

  void it("drops old results and unused files when room runs out", async (t) => {
    const world = await World.open(t, { config: { maxResultBytes: 3000, maxFileBytes: 2500 } });
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const input = world.folder(`input${n}`, { x: randomBytes(700).toString("hex") });
      ids.push(await world.submit('head -c 2000 /dev/urandom > "$COLAB_OUT/x"', "--input", input));
      assert.equal((await world.finished(ids.at(-1) ?? ""))["state"], "done");
    }
    assert.match((await world.run("result", ids[0] ?? "")).err, /no longer kept/);
    assert.equal((await world.run("result", ids[1] ?? "")).code, 0);
    const kept = readdirSync(join(world.state, "files")).reduce((sum, name) => sum + statSync(join(world.state, "files", name)).size, 0);
    assert.ok(kept <= 2500);
    const big = world.folder("big", { x: randomBytes(3000).toString("hex") });
    assert.match((await world.run("submit", "--run", "true", "--input", big)).err, /no room/);
  });

  void it("refuses bad jobs and explains wrong usage", async (t) => {
    const world = await World.open(t);
    for (const [job, message] of [
      [{ gpus: ["L4"], limit: 1 }, /needs a command/],
      [{ run: "true", gpus: ["H100"], limit: 1 }, /GPUs are/],
      [{ run: "true", gpus: ["L4"], limit: 999 }, /180 minutes/],
      [{ run: "true", gpus: ["L4"], limit: 1, files: [{ name: "../x", sha256: "0".repeat(64), size: 1 }] }, /file names/],
      [{ run: "true", gpus: ["L4"], limit: 1, input: { sha256: "../../etc/passwd", size: 1 } }, /SHA-256/],
      [{ run: "true", gpus: ["L4"], limit: 1, input: { sha256: "0".repeat(64), size: 1e12 } }, /over 256 MiB/],
    ] as const) {
      const { reply, close } = await world.raw({ op: "submit", job });
      assert.match(string(reply["error"]), message);
      close();
    }
    const { frames, close } = await world.raw({ op: "submit", job: { run: "true", gpus: ["L4"], limit: 1, input: { sha256: "0".repeat(64), size: 3 } } });
    await frames.say({ proofs: {} });
    await frames.write("abc");
    assert.match(string((await frames.line())["error"]), /changed while it was sent/);
    close();
    assert.deepEqual(readdirSync(join(world.state, "incoming")), []);
    assert.equal((await world.run("status", "../../state.json")).code, 1);
    assert.equal((await world.run("result", "c1-00000000")).code, 1);
    assert.equal((await world.run("submit")).code, 2);
    assert.equal((await world.run("submit", "--nonsense")).code, 2);
    assert.equal(world.google.count("create"), 0);
  });
});

void it("knows which paths are safe", () => {
  for (const path of ["a", "a/b", "a/b/c/d/e.txt", "A-1_b.tar.gz"]) assert.ok(safePath(path), path);
  for (const path of ["", ".", "..", "/a", "a/", "a//b", "a/../b", ".hidden", "-rf", "_a", "a b", "a\nb", "a\\b", "a/b/c/d/e/f", "x".repeat(121), 7, null]) assert.ok(!safePath(path), String(path));
  assert.ok(distinctPaths(["a/b", "a/c", "ab"]));
  assert.ok(!distinctPaths(["a/b", "a"]));
  assert.ok(!distinctPaths(["a/b/c", "a/b"]));
});

void it("hands over the desktop's login and keeps the last one while the keyring is locked", async () => {
  const root = mkdtempSync(join(tmpdir(), "colab-login-"));
  const reader = join(root, "reader");
  const target = join(root, "handover/login.json");
  mkdirSync(dirname(target));
  const hand = (script: string): Promise<number> => new Promise((resolve) => {
    writeFileSync(reader, `#!${process.env["SHELL_FOR_TEST"] ?? "/bin/sh"}\n${script}\n`, { mode: 0o755 });
    execFile(LOGIN, [target], { env: { ...process.env, AGENT_COLAB_READ_LOGIN: reader } }, (error, out, err) => {
      assert.ok(!(out + err).includes("secret"));
      resolve(error === null ? 0 : Number(error.code));
    });
  });
  assert.equal(await hand('echo secret-1 > "$1"'), 0);
  assert.equal(text(target), "secret-1\n");
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.equal(await hand('echo secret-half > "$1"; echo secret >&2; exit 1'), 0);
  assert.equal(text(target), "secret-1\n");
  assert.equal(await hand('echo secret-2 > "$1"'), 0);
  assert.equal(text(target), "secret-2\n");
  assert.equal(await hand("exit 3"), 0);
  assert.ok(!existsSync(target));
  assert.deepEqual(readdirSync(dirname(target)), []);
  rmSync(root, { recursive: true });
});
