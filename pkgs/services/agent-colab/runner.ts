import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.ts";
import type { Google, Operation } from "./google.ts";
import { ColabError } from "./google.ts";
import { Kernel } from "./kernel.ts";
import { blobsOf, clip, distinctPaths, MAX_LOG, MAX_OUTPUT_BYTES, MAX_OUTPUTS, object, safePath, safeSize, SHA256, string } from "./protocol.ts";
import type { Blob, JsonObject, Log } from "./protocol.ts";
import type { Job, Machine, Output, Store } from "./store.ts";
import { PART, Vm } from "./vm.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const IDLE = 2 * MINUTE;
const LEASE = 10 * MINUTE;
const BEAT = 30 * SECOND;
const POLL = 4 * SECOND;
const SETUP = 30 * MINUTE;
// The machine stops a job at its limit. This much later the broker stops waiting for that.
const GRACE = 5 * MINUTE;
const SILENT = 8 * MINUTE;
const NEVER_STARTED = 2 * MINUTE;
const GPU_WAIT = 30 * MINUTE;
const CREATE = 10 * MINUTE;
// A creation whose answer was lost can still produce a machine this long after the request.
const SETTLE = 3 * MINUTE;
const ATTEMPTS = 2;
const PARALLEL = 4;
const TOO_SMALL = 99;
const NO_GPU = new Set(["NO_RUNTIMES", "NOT_ELIGIBLE"]);
const FULL = "TOO_MANY_ACTIVE_RUNTIMES";
// Google documents no reason for an account without units, so its words count as well as the balance.
const UNITS = /compute[\s_-]*units?|(?<![a-z])ccus?(?![a-z])|insufficient[\s_-]*(?:balance|credits?|units?)/i;
const ROOT = "/content/colab-job";
const PROGRAM = "/content/colab-job.py";
const TICKET = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

interface Finding {
  exit: number | null;
  late: boolean;
  error: string | null;
  seconds: number | null;
  files: Output[];
  log: Blob | null;
}

function reasonOf(error: unknown): string | undefined {
  return error instanceof ColabError ? error.reason : undefined;
}

function deniesMachine(error: unknown): error is ColabError {
  return error instanceof ColabError && (error.denied || NO_GPU.has(error.reason ?? "") || error.reason === FULL || UNITS.test(error.message));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logBlob(value: unknown): Blob | null {
  const { sha256, size } = object(value);
  return typeof sha256 === "string" && SHA256.test(sha256) && safeSize(size, MAX_LOG) ? { sha256, size } : null;
}

function finding(report: JsonObject): Finding {
  const listed = Array.isArray(report["files"]) ? report["files"] : [];
  const files: Output[] = [];
  let error = typeof report["error"] === "string" ? clip(report["error"], 1000) : null;
  let total = 0;
  for (const entry of listed.slice(0, MAX_OUTPUTS + 1).map(object)) {
    const { path, sha256, size } = entry;
    if (!safePath(path) || typeof sha256 !== "string" || !SHA256.test(sha256) || !safeSize(size, MAX_OUTPUT_BYTES)) {
      error = `a result has a name or size the broker doesn't take: ${clip(path, 100)}`;
      break;
    }
    total += size;
    files.push({ path, sha256, size });
  }
  if (files.length > MAX_OUTPUTS || total > MAX_OUTPUT_BYTES) error = `the results are over ${MAX_OUTPUTS} files or ${MAX_OUTPUT_BYTES >> 20} MiB`;
  if (!distinctPaths(files.map(({ path }) => path))) error = "two results have the same name";
  const exit = report["exit"];
  return {
    exit: typeof exit === "number" && Number.isInteger(exit) ? exit : null, late: report["late"] === true, error,
    seconds: typeof report["seconds"] === "number" ? report["seconds"] : null, files: error === null ? files : [], log: logBlob(report["log"]),
  };
}

async function eachPart(count: number, work: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, count) }, async () => {
    while (next < count) await work(next++);
  }));
}

export interface Health {
  hold: string | null;
  problem: { text: string; since: number } | null;
  balance: { units: number; at: number } | null;
  tail: string;
}

// Works through the queue on one machine. Every step starts from the saved state, so a restart carries on.
export class Runner {
  readonly health: Health = { hold: null, problem: null, balance: null, tail: "" };
  private readonly config: Config;
  private readonly store: Store;
  private readonly google: Google;
  private readonly log: Log;
  private readonly program: string;
  private readonly version: string;
  private vm: Vm | null = null;
  private kernel: Kernel | null = null;
  private beating: NodeJS.Timeout | undefined;
  private lease: number | null = null;
  private idleSince: number | null = null;
  private wake: () => void = () => undefined;
  private poked = false;
  private work: { id: string; stop: AbortController } | null = null;
  private readonly sending = new Map<string, Promise<void>>();

  constructor(config: Config, store: Store, google: Google, log: Log, program: string) {
    this.config = config;
    this.store = store;
    this.google = google;
    this.log = log;
    this.program = program;
    this.version = createHash("sha256").update(program).digest("hex");
  }

  // A new job or a cancellation ends a wait early.
  poke(): void {
    this.poked = true;
    this.wake();
  }

  cancel(job: Job): void {
    job.cancel = true;
    if (job.state === "waiting") this.store.finish(job, "cancelled", "CANCELLED");
    else this.store.save();
    if (this.work?.id === job.id) this.work.stop.abort(new ColabError("cancelled", { reason: "CANCELLED" }));
    this.log({ event: "cancel", job: job.id });
    this.poke();
  }

  private async wait(ms: number): Promise<void> {
    const stop = new AbortController();
    this.wake = () => {
      stop.abort();
    };
    if (!this.poked) await sleep(ms * this.config.pace, undefined, { signal: stop.signal }).catch(() => undefined);
    this.wake = () => undefined;
    this.poked = false;
  }

  private async pause(ms: number, signal?: AbortSignal): Promise<void> {
    return sleep(ms * this.config.pace, undefined, { signal });
  }

  private since(ms: number): number {
    return (Date.now() - ms) / this.config.pace;
  }

  private trouble(text: string): void {
    const clean = clip(this.google.redact(text), 500);
    if (this.health.problem?.text !== clean) {
      this.health.problem = { text: clean, since: this.health.problem?.since ?? Date.now() };
      this.log({ event: "problem", error: clean });
    }
  }

  async run(): Promise<never> {
    for (;;) {
      try {
        await this.step();
      } catch (error) {
        if (this.store.broken) throw error;
        this.trouble(messageOf(error));
        await this.wait(MINUTE);
      }
    }
  }

  private async step(): Promise<void> {
    this.store.prune();
    const { machine } = this.store;
    if (machine?.closing === true) {
      await this.release(machine);
      return;
    }
    const job = this.store.current();
    if (job === undefined) {
      await this.idle(machine);
      return;
    }
    this.idleSince = null;
    if (job.state === "waiting" && this.store.capReached()) {
      if (machine !== undefined) {
        this.close(machine);
        return;
      }
      this.health.hold = `today's ${this.config.unitsPerDay} compute units are used up. It starts after 00:00 UTC`;
      await this.wait(MINUTE);
      return;
    }
    if (job.state === "running" && (machine === undefined || job.cancel)) {
      if (job.cancel) this.store.finish(job, "cancelled", "CANCELLED");
      else this.requeue(job);
      if (machine !== undefined) this.close(machine);
      return;
    }
    if (machine !== undefined && (machine.key !== job.key || !job.gpus.includes(machine.gpu) || machine.program !== this.version)) {
      if (job.state === "running") this.requeue(job);
      this.close(machine);
      return;
    }
    await this.attempt(job);
  }

  private async idle(machine: Machine | undefined): Promise<void> {
    this.health.hold = null;
    if (machine === undefined) {
      if (this.health.problem !== null && await this.google.hasLogin()) this.health.problem = null;
      await this.wait(MINUTE);
      return;
    }
    this.idleSince ??= Date.now();
    const left = IDLE - this.since(this.idleSince);
    if (left <= 0 || !machine.ready || this.vm === null) this.close(machine);
    else await this.wait(left);
  }

  private requeue(job: Job): void {
    Object.assign(job, { state: "waiting", phase: null, started: null, machine: null, gpu: null, card: null });
    this.store.save();
  }

  private async attempt(job: Job): Promise<void> {
    const stop = new AbortController();
    this.work = { id: job.id, stop };
    this.health.tail = "";
    try {
      const machine = this.store.machine ?? await this.choose(job, stop.signal);
      if (machine === null) return;
      stop.signal.throwIfAborted();
      this.begin(job, machine);
      const vm = await this.connect(machine, stop.signal);
      await this.prepare(job, machine, vm, stop.signal);
      await this.make(job, machine, vm, stop.signal);
      this.health.problem = null;
    } catch (error) {
      await this.failed(job, stop.signal.aborted ? stop.signal.reason : error);
    } finally {
      if (this.vm !== null) this.vm.signal = undefined;
      this.work = null;
    }
  }

  private begin(job: Job, machine: Machine): void {
    this.health.hold = this.health.problem = null;
    if (job.state === "running" && job.machine === machine.id) return;
    Object.assign(job, { state: "running", phase: "machine", started: Date.now(), refusedSince: null, machine: machine.id, gpu: machine.gpu });
    this.store.save();
    this.log({ event: "job", job: job.id, name: job.name, machine: machine.id, gpu: machine.gpu });
  }

  private async failed(job: Job, error: unknown): Promise<void> {
    const reason = reasonOf(error);
    const message = clip(this.google.redact(messageOf(error)), 1000);
    const { machine } = this.store;
    this.log({ event: "attempt", job: job.id, machine: machine?.id ?? null, reason: reason ?? null, error: message });
    switch (reason) {
      case "CANCELLED":
        if (job.finished === null) this.store.finish(job, "cancelled", reason);
        if (machine?.ready === true && this.vm !== null) await this.discard(job, machine, this.vm);
        return;
      case "RUN_FAILED":
      case "BAD_OUTPUT":
      case "TIME_LIMIT":
      case "NO_GPU":
      case "NO_UNITS":
        this.store.finish(job, "failed", reason, message);
        return;
      case "GPU_TOO_SMALL":
        job.gpus = job.gpus.filter((gpu) => gpu !== machine?.gpu);
        if (job.gpus.length === 0) this.store.finish(job, "failed", reason, message);
        else this.requeue(job);
        break;
      case "SETUP_FAILED":
      case "STUCK":
        this.store.finish(job, "failed", reason === "STUCK" ? "TIME_LIMIT" : reason, message);
        break;
      case "MACHINE_LOST":
        job.lost++;
        if (job.lost >= ATTEMPTS) this.store.finish(job, "failed", reason, message);
        else this.requeue(job);
        break;
      case undefined:
      default:
        // Google or the sign-in failed, not the job, so it keeps its place. A machine that existed counts as lost,
        // or a job could open one after another.
        if (machine?.live === true) job.lost++;
        if (job.lost >= ATTEMPTS) this.store.finish(job, "failed", "MACHINE_LOST", message);
        else this.requeue(job);
        this.trouble(message);
        this.health.hold = message;
        if (machine !== undefined) this.close(machine);
        else await this.wait(MINUTE);
        return;
    }
    if (machine !== undefined) this.close(machine);
  }

  // Tries the GPUs in the job's order. Null means to come back later.
  private async choose(job: Job, signal: AbortSignal): Promise<Machine | null> {
    let refusal = "";
    let full = false;
    let broke = true;
    for (const gpu of job.gpus) {
      try {
        return await this.open(job, gpu, signal);
      } catch (error) {
        const { machine } = this.store;
        if (!deniesMachine(error)) throw error;
        if (machine !== undefined) {
          this.close(machine);
          await this.release(machine);
        }
        signal.throwIfAborted();
        refusal = messageOf(error);
        full = reasonOf(error) === FULL;
        if (full) break;
        broke &&= UNITS.test(refusal) || await this.outOfUnits();
      }
    }
    if (full) this.health.hold = "the account already has a machine open that isn't the broker's";
    else if (broke) {
      const left = this.health.balance === null ? "" : ` (${this.health.balance.units} left)`;
      throw new ColabError(`the Colab account is out of compute units${left}, so Google gave no machine. Submit again once it has units: ${refusal}`, { reason: "NO_UNITS" });
    } else {
      job.refusedSince ??= Date.now();
      this.store.save();
      if (this.since(job.refusedSince) >= GPU_WAIT) throw new ColabError(`no ${job.gpus.join(", ")} was free: ${refusal}`, { reason: "NO_GPU" });
      this.health.hold = `no ${job.gpus.join(", ")} is free. Trying again every minute`;
    }
    await this.wait(MINUTE);
    return null;
  }

  private async open(job: Job, gpu: string, signal: AbortSignal): Promise<Machine> {
    const fits = (await this.google.specs()).filter((spec) => spec["accelerator"] === gpu && spec["variant"] === "VARIANT_GPU");
    const spec = fits.find(({ shape }) => shape === "SHAPE_STANDARD") ?? fits[0];
    if (spec === undefined) throw new ColabError(`the account can't use ${gpu} now`, { reason: "NOT_ELIGIBLE" });
    const before = await this.balance();
    signal.throwIfAborted();
    const machine: Machine = {
      id: `broker-${randomUUID()}`, request: randomUUID(), gpu, key: job.key, program: this.version, operation: null, kernel: null, settled: false, live: false,
      booted: false, ready: false, closing: false, opened: Date.now(), hourly: this.config.gpus[gpu] ?? 0, card: null, setupSeconds: null, jobs: 0,
    };
    this.store.openMachine(machine);
    await this.create(machine, spec, signal);
    const after = await this.balance();
    // Another machine on the account may start or stop in between, so a strange difference isn't used.
    const measured = (after?.hourly ?? 0) - (before?.hourly ?? 0);
    if (measured > machine.hourly / 4 && measured < machine.hourly * 4) machine.hourly = measured;
    this.store.save();
    this.log({ event: "machine", machine: machine.id, gpu, hourly: machine.hourly });
    return machine;
  }

  private async create(machine: Machine, spec: unknown, signal: AbortSignal): Promise<void> {
    const created = await this.google.create(machine.id, machine.request, spec, signal);
    if (created !== null) {
      machine.operation = created.name;
      this.store.save();
      await this.created(machine, created, signal);
      return;
    }
    machine.settled = machine.live = true;
    this.store.save();
  }

  private async created(machine: Machine, operation: Operation, signal: AbortSignal): Promise<void> {
    const started = Date.now();
    try {
      for (let { done } = operation; !done;) {
        if (this.since(started) > CREATE) throw new ColabError("Colab took too long to start a machine", { reason: "CREATE_TIMEOUT" });
        const asked = Date.now();
        done = (await this.google.awaitOperation(operation.name, signal)).done;
        if (!done && this.since(asked) < 2 * SECOND) await this.pause(2 * SECOND, signal);
      }
    } catch (error) {
      if (deniesMachine(error)) machine.settled = true;
      throw error;
    }
    machine.settled = machine.live = true;
    this.store.save();
  }

  private async outOfUnits(): Promise<boolean> {
    const now = await this.balance();
    return now !== null && round2(now.units) <= 0;
  }

  private async balance(): Promise<{ units: number; hourly: number } | null> {
    const now = await this.google.balance();
    if (now !== null) this.health.balance = { units: round2(now.units), at: Date.now() };
    return now;
  }

  // Picks up a machine from before a restart, wherever its start had got to.
  private async connect(machine: Machine, signal: AbortSignal): Promise<Vm> {
    if (this.vm?.id === machine.id) {
      this.vm.signal = signal;
      return this.vm;
    }
    if (!machine.settled) {
      if (machine.operation === null) throw new ColabError("the broker stopped while it asked for a machine", { reason: "UNSETTLED" });
      await this.created(machine, { name: machine.operation, done: false }, signal);
    }
    let runtime;
    try {
      runtime = await this.google.get(machine.id, signal);
    } catch (error) {
      if (error instanceof ColabError && error.status === 404) throw new ColabError("Colab ended the machine early", { reason: "MACHINE_LOST" });
      throw error;
    }
    const vm = new Vm(this.google, machine.id, runtime, this.config.pace);
    vm.signal = signal;
    this.kernel?.close();
    const kernel = this.kernel = new Kernel({
      // Separate from the job's, so a cancelled job doesn't stop the signs of life.
      vm: new Vm(this.google, machine.id, runtime, this.config.pace), machine, cell: this.cell(), pace: this.config.pace,
      save: () => {
        this.store.save();
      },
      log: ({ error, ...record }) => {
        this.log({ ...record, ...(error === undefined ? {} : { error: this.google.redact(string(error)) }) });
      },
    });
    if (!machine.booted) await this.boot(machine, vm, kernel, signal);
    void kernel.keep();
    let failing = false;
    const beat = (): void => {
      kernel.vm.write(`${ROOT}/lease`, randomUUID(), { tries: 4, timeout: BEAT }).then(() => {
        this.lease = Date.now();
        failing = false;
      }, (error: unknown) => {
        if (!failing && !kernel.closed) this.log({ event: "lease", machine: machine.id, error: clip(this.google.redact(messageOf(error))) });
        failing = true;
      });
    };
    clearInterval(this.beating);
    this.lease = null;
    this.beating = setInterval(beat, BEAT * this.config.pace);
    beat();
    this.vm = vm;
    return vm;
  }

  // The cell runs until the machine goes and passes on what the program says, so Colab sees a notebook at work.
  private cell(): string {
    const { pace } = this.config;
    const every = Math.max(0.02, pace);
    const options = JSON.stringify({
      lease_s: LEASE / SECOND * pace, idle_s: SETUP / SECOND * pace, say_s: BEAT / SECOND * pace, every_s: every, part_bytes: PART, most_files: MAX_OUTPUTS,
    });
    return `import subprocess, time
log = open('${PROGRAM}.log', 'a+', errors='replace')
log.seek(0, 2)
program = subprocess.Popen(['python3', '-u', '${PROGRAM}', '${ROOT}', '${options}'], stdout=open('${PROGRAM}.log', 'ab'), stderr=subprocess.STDOUT, start_new_session=True)
print('program started', flush=True)
while True:
    over = program.poll() is not None
    said = ''.join(line for line in log if line.startswith('colab-job '))
    if said:
        print(said, end='', flush=True)
    if over:
        break
    time.sleep(${every})`;
  }

  private async boot(machine: Machine, vm: Vm, kernel: Kernel, signal: AbortSignal): Promise<void> {
    if (await this.status(vm) === undefined) {
      await this.lost(async () => {
        await vm.write(PROGRAM, this.program);
        await kernel.start(signal);
      });
    }
    machine.booted = true;
    this.store.save();
  }

  // Failures between the broker and the machine, after their own retries, count as the loss of the machine.
  private async lost<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ColabError && error.reason !== undefined && error.reason !== "MISSING") throw error;
      if (this.work?.stop.signal.aborted === true) throw error;
      throw new ColabError(`the machine stopped answering: ${messageOf(error)}`, { reason: "MACHINE_LOST" });
    }
  }

  private async status(vm: Vm): Promise<JsonObject | undefined> {
    return vm.status(`${ROOT}/status.json`);
  }

  // Follows the machine's program until `look` finds what it waits for, and sends the files it asks for.
  private async follow<T>(vm: Vm, allowed: readonly Blob[], signal: AbortSignal, look: (status: JsonObject, waited: number) => T | undefined): Promise<T> {
    const started = Date.now();
    let heard = started;
    for (;;) {
      signal.throwIfAborted();
      let status: JsonObject | undefined;
      let patience = NEVER_STARTED;
      try {
        status = await this.status(vm);
        // A machine that is gone answers as if only the file were missing.
        if (status === undefined) await vm.refresh();
      } catch (error) {
        signal.throwIfAborted();
        if (reasonOf(error) === "MACHINE_LOST") throw error;
        patience = SILENT;
      }
      if (status !== undefined) {
        heard = Date.now();
        this.supply(vm, status["need"], allowed);
        const found = look(status, this.since(started));
        if (found !== undefined) return found;
      } else if (this.since(heard) > patience) {
        throw new ColabError("the machine stopped answering", { reason: "MACHINE_LOST" });
      }
      await this.pause(POLL, signal);
    }
  }

  // The machine only gets files that belong to its own code or its current job, whatever it asks for.
  private supply(vm: Vm, need: unknown, allowed: readonly Blob[]): void {
    for (const entry of (Array.isArray(need) ? need : []).slice(0, 64).map(object)) {
      const { ticket, sha256, have } = entry;
      const blob = allowed.find((other) => other.sha256 === sha256);
      if (typeof ticket !== "string" || !TICKET.test(ticket) || blob === undefined || this.sending.has(ticket)) continue;
      const sent = this.upload(vm, ticket, blob, new Set(Array.isArray(have) ? have : []));
      this.sending.set(ticket, sent);
      sent.catch((error: unknown) => {
        this.sending.delete(ticket);
        this.log({ event: "upload", machine: vm.id, error: clip(this.google.redact(messageOf(error))) });
      });
    }
  }

  // `have` comes from the machine. A wrong one only harms the machine's own copy, which it checks as a whole.
  private async upload(vm: Vm, ticket: string, { sha256, size }: Blob, have: ReadonlySet<unknown>): Promise<void> {
    const count = Math.ceil(size / PART);
    const missing = Array.from({ length: count }, (_, index) => index).filter((index) => !have.has(index));
    const started = Date.now();
    let bytes = 0;
    let waited = 0;
    let retries = 0;
    let retried: string | null = null;
    const source = await open(this.store.path(sha256), "r");
    try {
      await eachPart(missing.length, async (next) => {
        const index = missing[next] ?? 0;
        const block = Buffer.alloc(Math.min(PART, size - index * PART));
        await source.read(block, 0, block.length, index * PART);
        await vm.write(`${ROOT}/blobs/${ticket}.${index}`, block, {
          answered: (ms) => {
            waited += ms;
          },
          failed: (error) => {
            retries++;
            retried = clip(this.google.redact(messageOf(error)));
          },
        });
        bytes += block.length;
      });
      await vm.write(`${ROOT}/blobs/${ticket}.ready`, String(count));
      this.log({
        event: "upload", machine: vm.id, file: sha256.slice(0, 12), bytes, parts: missing.length, skipped: count - missing.length,
        seconds: seconds(Date.now() - started), answerSeconds: seconds(waited / Math.max(1, missing.length)), retries, retried,
      });
    } finally {
      await source.close();
    }
  }

  private async prepare(job: Job, machine: Machine, vm: Vm, signal: AbortSignal): Promise<void> {
    if (machine.ready) return;
    job.phase = "setup";
    this.store.save();
    let asked = false;
    const { code, files, setup, run } = job;
    const env = JSON.stringify({ key: machine.key, gpu: machine.gpu, code, files, setup, run, setup_s: SETUP / SECOND * this.config.pace });
    const report = await this.follow(vm, blobsOf({ code, files, input: null }), signal, (status, waited) => {
      if (status["phase"] === "waiting" && !asked) {
        asked = true;
        vm.write(`${ROOT}/inbox/env.json`, env).catch(() => {
          asked = false;
        });
      }
      if (waited > SETUP + GRACE) throw new ColabError("the machine took too long to set up", { reason: "SETUP_FAILED" });
      return status["phase"] === "ready" || status["phase"] === "failed" ? status : undefined;
    });
    machine.card = job.card = clip(report["card"], 200);
    if (report["phase"] === "failed") {
      const log = logBlob(report["log"]);
      if (log !== null) await this.lost(async () => this.fetch(job, vm, `${ROOT}/parts/setup`, [], log));
      throw new ColabError(clip(report["error"], 1000) || "setup failed", { reason: "SETUP_FAILED" });
    }
    machine.ready = true;
    machine.setupSeconds = typeof report["setup_s"] === "number" ? report["setup_s"] : null;
    job.setupSeconds = machine.setupSeconds;
    this.store.save();
  }

  private async make(job: Job, machine: Machine, vm: Vm, signal: AbortSignal): Promise<void> {
    const { input, settings } = job;
    job.card = machine.card;
    job.phase = "run";
    this.store.save();
    const limit = job.limit * MINUTE;
    const order = JSON.stringify({ input, settings, limit_s: limit / SECOND * this.config.pace, most_bytes: MAX_OUTPUT_BYTES });
    let sent = false;
    let begun: number | null = null;
    const report = await this.follow(vm, blobsOf({ code: null, files: [], input }), signal, (status, waited) => {
      const now = object(status["job"]);
      if (now["id"] !== job.id) {
        if (!sent) {
          sent = true;
          vm.write(`${ROOT}/inbox/${job.id}.json`, order).catch(() => {
            sent = false;
          });
        }
        if (waited > SILENT) throw new ColabError("the machine didn't start the job", { reason: "MACHINE_LOST" });
        return undefined;
      }
      this.health.tail = clipTail(now["tail"]);
      if (now["phase"] === "done") return now;
      if (now["phase"] === "run") begun ??= Date.now();
      if (begun !== null && this.since(begun) > limit + GRACE) throw new ColabError("the machine didn't stop the job at its time limit", { reason: "STUCK" });
      if (begun === null && waited > SETUP) throw new ColabError("the input didn't arrive", { reason: "MACHINE_LOST" });
      return undefined;
    });
    const found = finding(report);
    job.phase = "fetch";
    job.exitCode = found.exit;
    job.seconds = found.seconds;
    this.store.save();
    await this.lost(async () => this.fetch(job, vm, `${ROOT}/parts/${job.id}`, found.files, found.log));
    machine.jobs++;
    if (found.exit === TOO_SMALL && !found.late) throw new ColabError(`the ${machine.gpu} is too small for this job`, { reason: "GPU_TOO_SMALL" });
    await this.discard(job, machine, vm);
    if (found.late) throw new ColabError(`the job passed its limit of ${job.limit} minutes`, { reason: "TIME_LIMIT" });
    if (found.error !== null) throw new ColabError(found.error, { reason: "BAD_OUTPUT" });
    if (found.exit !== 0) throw new ColabError(`the run command stopped with exit code ${found.exit ?? "unknown"}`, { reason: "RUN_FAILED" });
    this.store.finish(job, "done");
    this.log({ event: "done", job: job.id, machine: machine.id, units: job.units });
  }

  private async fetch(job: Job, vm: Vm, folder: string, files: Output[], log: Blob | null): Promise<void> {
    this.store.startResult(job.id);
    job.outputs = [];
    job.log = null;
    const one = async (index: number | "log", { sha256, size }: Blob): Promise<void> => {
      const target = await this.store.createResult(job.id, index);
      try {
        await eachPart(Math.ceil(size / PART), async (part) => {
          const block = await vm.readPart(`${folder}/${index}.${part}`);
          if (block.length !== Math.min(PART, size - part * PART)) throw new ColabError("a result arrived with the wrong size", { reason: "BAD_OUTPUT" });
          await target.write(block, 0, block.length, part * PART);
        });
      } finally {
        await target.close();
      }
      if (await this.store.hashResult(job.id, index) !== sha256) throw new ColabError("a result arrived damaged", { reason: "BAD_OUTPUT" });
    };
    if (log !== null) {
      await one("log", log);
      job.log = log;
    }
    for (const [index, file] of files.entries()) await one(index, file);
    job.outputs = files;
    this.store.save();
  }

  // Makes the machine's program drop the job and what it left. A machine that doesn't confirm goes.
  private async discard(job: Job, machine: Machine, vm: Vm): Promise<void> {
    const signal = AbortSignal.timeout(Math.max(1000, MINUTE * this.config.pace));
    vm.signal = signal;
    try {
      await vm.write(`${ROOT}/inbox/${job.id}.taken`, "1");
      await this.follow(vm, [], signal, (status) => (object(status["job"])["id"] === job.id ? undefined : true));
    } catch {
      this.close(machine);
    } finally {
      vm.signal = this.work?.stop.signal;
    }
  }

  private close(machine: Machine): void {
    clearInterval(this.beating);
    const { kernel } = this;
    this.log({
      event: "close", machine: machine.id, gpu: machine.gpu, minutes: Math.round((Date.now() - machine.opened) / MINUTE * 10) / 10, jobs: machine.jobs,
      connected: iso(kernel?.opened), dropped: iso(kernel?.dropped), heard: iso(kernel?.heard), said: kernel?.said ?? null,
      lease: iso(this.lease), answered: iso(Math.max(this.vm?.answered ?? 0, kernel?.vm.answered ?? 0)),
    });
    kernel?.close();
    this.kernel = null;
    this.vm = null;
    this.sending.clear();
    this.idleSince = null;
    machine.closing = true;
    this.store.save();
  }

  // Goes on until Google no longer lists the machine. Nothing else starts before that.
  private async release(machine: Machine): Promise<void> {
    const started = Date.now();
    let goneSince: number | null = null;
    for (let delay = 2 * SECOND, tries = 1; ; delay = Math.min(delay * 1.5, 30 * SECOND), tries++) {
      try {
        const over = machine.settled || (machine.operation === null ? undefined : await this.google.finished(machine.operation));
        await this.google.remove(machine.id);
        if (await this.google.listed(machine.id)) {
          machine.live = true;
          throw new Error("Google still lists it");
        }
        goneSince ??= Date.now();
        // Google forgets old operations. Without an answer, wait as if none had been recorded.
        if (over === true || (over === undefined && this.since(goneSince) >= SETTLE)) {
          this.store.forgetMachine(machine);
          this.health.problem = null;
          this.log({ event: "gone", machine: machine.id, gpu: machine.gpu, jobs: machine.jobs });
          return;
        }
      } catch (error) {
        goneSince = null;
        if (tries > 1) {
          this.trouble(`${machine.gpu} machine ${machine.id} may still be running and costing units. Google hasn't confirmed its deletion since `
            + `${new Date(started).toISOString()}, and the broker keeps trying: ${messageOf(error)}`);
        }
      }
      await this.pause(delay);
    }
  }
}

function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined || ms === 0 ? null : new Date(ms).toISOString();
}

function seconds(ms: number): number {
  return Math.round(ms / 100) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clipTail(value: unknown): string {
  return string(value).replaceAll(/[^\P{Cc}\n]+/gu, " ").slice(-2000);
}
