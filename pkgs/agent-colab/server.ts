import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import type { Config } from "./config.ts";
import { Frames } from "./frames.ts";
import type { Google } from "./google.ts";
import { blobsOf, caller, clip, JOB_ID, object, parseJob, Refused, string, UnknownJob } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import type { Runner } from "./runner.ts";
import type { Job, Store } from "./store.ts";

const MAX_CONNECTIONS = 32;
const MAX_TRANSFERS = 4;
const MAX_QUEUE = 50;
const QUIET = 120_000;

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export class Service {
  private readonly config: Config;
  private readonly store: Store;
  private readonly runner: Runner;
  private readonly google: Google;
  private readonly log: Log;
  private readonly peerPid: (socket: Socket) => number | null;
  private connections = 0;
  private transfers = 0;

  constructor(options: { config: Config; store: Store; runner: Runner; google: Google; log: Log; peerPid: (socket: Socket) => number | null }) {
    ({ config: this.config, store: this.store, runner: this.runner, google: this.google, log: this.log, peerPid: this.peerPid } = options);
  }

  private job(value: unknown): Job {
    const id = string(value);
    const job = JOB_ID.test(id) ? this.store.job(id) : undefined;
    if (job === undefined) throw new UnknownJob(`there is no job ${clip(id, 40)}`);
    return job;
  }

  private view(job: Job): JsonObject {
    const { id, name, state, phase, reason, error, gpus, gpu, card, limit, exitCode, seconds, setupSeconds, units, outputs, expired } = job;
    const ahead = state === "waiting" ? this.store.active().indexOf(job) : 0;
    const note = state !== "waiting" ? null : ahead > 0 ? `waiting behind ${ahead}` : this.runner.health.hold ?? "next";
    return {
      id, name, state, phase, note, reason, error, gpus, gpu, card, limitMinutes: limit, exitCode, seconds, setupSeconds, units,
      submitted: iso(job.submitted), started: iso(job.started), finished: iso(job.finished), from: job.caller.root,
      outputs: outputs.map(({ path, size, sha256 }) => ({ name: path, size, sha256 })), expired, availableUntil: iso(this.store.availableUntil(job)),
    };
  }

  private async overview(): Promise<JsonObject> {
    const { machine } = this.store;
    const { hold, problem, balance } = this.runner.health;
    return {
      ok: true,
      machine: machine === undefined ? null : {
        id: machine.id, gpu: machine.gpu, card: machine.card, opened: iso(machine.opened), hourly: machine.hourly, jobs: machine.jobs,
        state: machine.closing ? "deleting" : machine.ready ? "ready" : machine.booted ? "setup" : "starting",
      },
      queue: this.store.active().map((job) => this.view(job)),
      today: { units: this.store.unitsToday(), cap: this.config.unitsPerDay },
      signedIn: await this.google.hasLogin(), hold,
      problem: problem === null ? null : { text: problem.text, since: iso(problem.since) },
      balance: balance === null ? null : { units: balance.units, at: iso(balance.at) },
    };
  }

  private async submit(request: JsonObject, frames: Frames, pid: number | null): Promise<void> {
    const spec = parseJob(request["job"], Object.keys(this.config.gpus));
    const check = (): void => {
      if (this.store.capReached()) {
        throw new Refused(`today's ${this.config.unitsPerDay} compute units are used up (${this.store.unitsToday()}). Submit again after 00:00 UTC`);
      }
      if (this.store.active().length >= MAX_QUEUE) throw new Refused(`the queue is full with ${MAX_QUEUE} jobs`);
    };
    check();
    const blobs = blobsOf(spec);
    const unpin = this.store.pin(blobs);
    let free = (): void => undefined;
    try {
      const have = blobs.filter(({ sha256 }) => this.store.has(sha256));
      const need = blobs.filter(({ sha256 }) => !this.store.has(sha256));
      if (have.some(({ sha256, size }) => this.store.size(sha256) !== size)) throw new Refused("a file has the wrong size");
      free = this.store.reserve(need.reduce((sum, { size }) => sum + size, 0));
      // Knowing a hash must not be enough to have the broker hand a stored file to a machine.
      const nonce = randomBytes(32).toString("hex");
      await frames.say({ ok: true, nonce, need: need.map(({ sha256 }) => sha256), prove: have.map(({ sha256 }) => sha256) });
      const proofs = object((await frames.line())["proofs"]);
      for (const { sha256 } of have) {
        if (string(proofs[sha256]) !== await this.store.proof(sha256, nonce)) throw new Refused("the client doesn't have a file it named");
      }
      for (const blob of need) await this.store.receive(blob, frames.bytes(blob.size));
      check();
      this.store.touch(blobs);
      const job = this.store.submit(spec, caller(request["caller"], pid));
      this.log({ event: "submit", job: job.id, name: job.name, gpus: job.gpus, limit: job.limit, caller: job.caller });
      this.runner.poke();
      await frames.say({ ok: true, job: this.view(job) });
    } finally {
      free();
      unpin();
    }
  }

  private async result(request: JsonObject, frames: Frames): Promise<void> {
    const job = this.job(request["id"]);
    if (job.finished === null) throw new Refused(`${job.id} is still ${job.state}`);
    if (job.expired) throw new Refused(`the result of ${job.id} is no longer kept`);
    const logSize = job.log?.size ?? 0;
    await frames.say({ ok: true, job: this.view(job), logSize });
    const send = async (index: number | "log", size: number): Promise<void> => {
      if (size === 0) return;
      for await (const chunk of createReadStream(this.store.resultPath(job.id, index), { highWaterMark: 1024 * 1024, end: size - 1 })) {
        await frames.write(chunk as Buffer);
      }
    };
    await send("log", logSize);
    for (const [index, { size }] of job.outputs.entries()) await send(index, size);
  }

  private async transfer(work: () => Promise<void>): Promise<void> {
    if (this.transfers >= MAX_TRANSFERS) throw new Refused("the Colab broker is busy with other files. Try again shortly");
    this.transfers++;
    try {
      await work();
    } finally {
      this.transfers--;
    }
  }

  private async answer(request: JsonObject, frames: Frames, pid: number | null): Promise<void> {
    switch (request["op"]) {
      case "submit":
        await this.transfer(async () => this.submit(request, frames, pid));
        return;
      case "result":
        await this.transfer(async () => this.result(request, frames));
        return;
      case "status":
        if (request["id"] === undefined) await frames.say(await this.overview());
        else {
          const job = this.job(request["id"]);
          await frames.say({ ok: true, job: this.view(job), tail: job.state === "running" ? this.google.redact(this.runner.health.tail) : "" });
        }
        return;
      case "list": {
        const limit = Math.min(200, Math.max(1, Number(request["limit"]) || 20));
        await frames.say({ ok: true, jobs: this.store.jobs.slice(-limit).toReversed().map((job) => this.view(job)) });
        return;
      }
      case "cancel": {
        const job = this.job(request["id"]);
        if (job.finished !== null) throw new Refused(`${job.id} is already ${job.state}`);
        this.runner.cancel(job);
        await frames.say({ ok: true, job: this.view(job) });
        return;
      }
      default:
        throw new Refused(`unknown op ${clip(request["op"], 20)}`);
    }
  }

  listener(): Server {
    return createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {
        socket.destroy();
      });
      if (this.connections >= MAX_CONNECTIONS) {
        socket.end(`${JSON.stringify({ ok: false, error: "the Colab broker is busy. Try again shortly" })}\n`);
        return;
      }
      this.connections++;
      socket.setTimeout(QUIET, () => {
        socket.destroy();
      });
      const pid = this.peerPid(socket);
      const frames = new Frames(socket, "the client");
      let request: JsonObject = {};
      const serve = async (): Promise<void> => {
        request = await frames.line();
        await this.answer(request, frames, pid);
      };
      void serve().catch(async (error: unknown) => {
        const internal = !(error instanceof Refused);
        const text = this.google.redact(error instanceof Error ? error.message : String(error));
        this.log({ event: "refused", op: clip(request["op"], 20), pid, error: clip(text, 600), internal });
        if (!socket.destroyed) await frames.say({ ok: false, unknownJob: error instanceof UnknownJob, error: internal ? "the Colab broker had an internal error. Its journal has the details" : text }).catch(() => undefined);
      }).finally(() => {
        this.connections--;
        socket.end(() => {
          socket.destroy();
        });
      });
    });
  }
}
