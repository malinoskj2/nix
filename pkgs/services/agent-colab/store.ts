import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { blobsOf, clip, isObject, Refused, SHA256 } from "./protocol.ts";
import type { Blob, Caller, JobSpec } from "./protocol.ts";

const DAY = 86400_000;
const RECORD_DAYS = 30;
const MAX_UNSTARTED = 100;

export type JobState = "waiting" | "running" | "done" | "failed" | "cancelled";

export interface Output extends Blob {
  path: string;
}

export interface Job extends JobSpec {
  id: string;
  // Jobs with the same key may share a machine.
  key: string;
  caller: Caller;
  state: JobState;
  phase: "machine" | "setup" | "run" | "fetch" | null;
  cancel: boolean;
  submitted: number;
  started: number | null;
  finished: number | null;
  refusedSince: number | null;
  lost: number;
  gpu: string | null;
  card: string | null;
  machine: string | null;
  reason: string | null;
  error: string | null;
  exitCode: number | null;
  seconds: number | null;
  setupSeconds: number | null;
  units: number | null;
  outputs: Output[];
  log: Blob | null;
  expired: boolean;
}

export interface Machine {
  id: string;
  request: string;
  gpu: string;
  key: string;
  program: string;
  operation: string | null;
  // The notebook kernel whose cell runs the machine's program.
  kernel: string | null;
  // Google has finished its creation, so nothing can appear after a deletion.
  settled: boolean;
  // It exists or may exist, so its time counts.
  live: boolean;
  booted: boolean;
  ready: boolean;
  closing: boolean;
  opened: number;
  hourly: number;
  card: string | null;
  setupSeconds: number | null;
  jobs: number;
}

interface Session {
  id: string;
  opened: number;
  closed: number;
  hourly: number;
}

interface State {
  version: 1;
  next: number;
  jobs: Job[];
  // The broker opens one. The list leaves room for more.
  machines: Machine[];
  sessions: Session[];
}

function utcDay(ms: number): number {
  return Math.floor(ms / DAY) * DAY;
}

export function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function valid(value: unknown): value is State {
  if (!isObject(value) || value["version"] !== 1 || typeof value["next"] !== "number") return false;
  return (["jobs", "machines", "sessions"] as const).every((name) => {
    const list = value[name];
    return Array.isArray(list) && list.every((entry) => isObject(entry) && typeof entry["id"] === "string");
  });
}

async function hashFile(path: string, prefix = ""): Promise<string> {
  const digest = createHash("sha256").update(prefix);
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

export class Store {
  private readonly root: string;
  private readonly config: Config;
  private readonly state: State;
  private readonly files = new Map<string, { size: number; used: number }>();
  private readonly pinned = new Map<string, number>();
  private reserved = 0;
  broken = false;

  constructor(root: string, config: Config) {
    this.root = root;
    this.config = config;
    for (const folder of ["files", "results", "incoming"]) mkdirSync(join(root, folder), { recursive: true, mode: 0o700 });
    for (const name of readdirSync(join(root, "incoming"))) rmSync(join(root, "incoming", name), { force: true });
    let text: string | null = null;
    try {
      text = readFileSync(join(root, "state.json"), "utf8");
    } catch (error) {
      if (!isObject(error) || error["code"] !== "ENOENT") throw error;
    }
    const state: unknown = text === null ? { version: 1, next: 1, jobs: [], machines: [], sessions: [] } : JSON.parse(text);
    if (!valid(state)) throw new Error("invalid Colab broker state");
    this.state = state;
    for (const name of readdirSync(join(root, "files"))) {
      if (!SHA256.test(name)) continue;
      const info = statSync(join(root, "files", name));
      this.files.set(name, { size: info.size, used: info.mtimeMs });
    }
    for (const name of readdirSync(join(root, "results"))) {
      const job = this.job(name);
      if (job === undefined || job.finished === null || job.expired) this.dropResult(name);
    }
  }

  get machine(): Machine | undefined {
    return this.state.machines[0];
  }

  get jobs(): readonly Job[] {
    return this.state.jobs;
  }

  job(id: string): Job | undefined {
    return this.state.jobs.find((job) => job.id === id);
  }

  // The running job, or else the oldest waiting one.
  current(): Job | undefined {
    return this.state.jobs.find((job) => job.state === "running") ?? this.state.jobs.find((job) => job.state === "waiting");
  }

  active(): Job[] {
    return this.state.jobs.filter((job) => job.state === "running" || job.state === "waiting");
  }

  // A queue that can't be saved could start a second machine after a restart, so the broker stops working.
  save(): void {
    if (this.broken) throw new Refused("the Colab broker can't save its queue and needs a restart");
    const path = join(this.root, "state.json");
    try {
      const fd = openSync(`${path}.tmp`, "w", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(this.state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(`${path}.tmp`, path);
      const folder = openSync(this.root, "r");
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
    } catch {
      this.broken = true;
      throw new Refused("the Colab broker can't save its queue and needs a restart");
    }
  }

  private record(line: Record<string, unknown>): void {
    appendFileSync(join(this.root, "ledger.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`, { mode: 0o600 });
  }

  submit(spec: JobSpec, caller: Caller): Job {
    const { code, files, setup, run } = spec;
    const key = createHash("sha256").update(JSON.stringify([code?.sha256 ?? null, files.map(({ name, sha256 }) => [name, sha256]), setup, run])).digest("hex");
    const job: Job = {
      ...spec, id: `c${this.state.next}-${randomBytes(4).toString("hex")}`, key, caller,
      state: "waiting", phase: null, cancel: false, submitted: Date.now(), started: null, finished: null, refusedSince: null, lost: 0,
      gpu: null, card: null, machine: null, reason: null, error: null, exitCode: null, seconds: null, setupSeconds: null, units: null,
      outputs: [], log: null, expired: false,
    };
    this.state.next++;
    this.state.jobs.push(job);
    this.save();
    return job;
  }

  finish(job: Job, state: "done" | "failed" | "cancelled", reason: string | null = null, error: string | null = null): void {
    job.finished = Date.now();
    const hourly = this.machine?.live === true && job.machine === this.machine.id ? this.machine.hourly : 0;
    const held = job.started === null ? 0 : (job.finished - job.started) / 1000;
    // What only the run needed goes, so the saved state stays small.
    Object.assign(job, {
      state, phase: null, reason, error: error === null ? null : clip(error, 1000), units: round(hourly * held / 3600),
      code: null, files: [], input: null, setup: null, run: "", settings: {},
    });
    this.save();
    if (job.started === null) return;
    const { id, name, caller, gpu, machine, seconds, setupSeconds, units, exitCode } = job;
    this.record({ type: "job", id, name, state, reason, gpu, machine, heldSeconds: Math.round(held), seconds, setupSeconds, units, exitCode, caller });
    this.prune();
  }

  openMachine(machine: Machine): void {
    if (this.state.machines.length > 0) throw new Error("the broker already has a machine");
    this.state.machines.push(machine);
    this.save();
  }

  // Only after Google confirmed that the machine is gone.
  forgetMachine(machine: Machine): void {
    const { id, gpu, opened, hourly, live, jobs } = machine;
    const closed = Date.now();
    this.state.machines = this.state.machines.filter((other) => other !== machine);
    if (live) this.state.sessions.push({ id, opened, closed, hourly });
    this.state.sessions = this.state.sessions.filter((session) => session.closed > closed - 3 * DAY);
    this.save();
    if (live) {
      const seconds = (closed - opened) / 1000;
      this.record({ type: "machine", id, gpu, opened: new Date(opened).toISOString(), seconds: Math.round(seconds), hourly, units: round(hourly * seconds / 3600), jobs });
    }
  }

  // Counts whole machines, so setup and idle time are in it.
  unitsToday(now = Date.now()): number {
    const start = utcDay(now);
    const open = this.state.machines.filter(({ live }) => live).map(({ opened, hourly }) => ({ opened, hourly, closed: now }));
    return round([...this.state.sessions, ...open].reduce((sum, { opened, closed, hourly }) => sum + hourly * Math.max(0, closed - Math.max(opened, start)) / 3600_000, 0));
  }

  capReached(): boolean {
    return this.config.unitsPerDay !== null && this.unitsToday() >= this.config.unitsPerDay;
  }

  has(sha256: string): boolean {
    return this.files.has(sha256);
  }

  size(sha256: string): number {
    return this.files.get(sha256)?.size ?? 0;
  }

  path(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error("bad file hash");
    return join(this.root, "files", sha256);
  }

  async proof(sha256: string, nonce: string): Promise<string> {
    return hashFile(this.path(sha256), nonce);
  }

  // Keeps files from being dropped between the check for them and the job that uses them.
  pin(blobs: readonly Blob[]): () => void {
    for (const { sha256 } of blobs) this.pinned.set(sha256, (this.pinned.get(sha256) ?? 0) + 1);
    return () => {
      for (const { sha256 } of blobs) {
        const left = (this.pinned.get(sha256) ?? 1) - 1;
        if (left > 0) this.pinned.set(sha256, left);
        else this.pinned.delete(sha256);
      }
    };
  }

  private droppable(): string[] {
    const used = new Set(this.active().flatMap((job) => blobsOf(job).map(({ sha256 }) => sha256)));
    return [...this.files].filter(([sha256]) => !used.has(sha256) && !this.pinned.has(sha256))
      .sort(([, a], [, b]) => a.used - b.used).map(([sha256]) => sha256);
  }

  private dropFile(sha256: string): void {
    rmSync(this.path(sha256), { force: true });
    this.files.delete(sha256);
  }

  reserve(bytes: number): () => void {
    const total = (): number => [...this.files.values()].reduce((sum, { size }) => sum + size, 0) + this.reserved + bytes;
    for (const sha256 of this.droppable()) {
      if (total() <= this.config.maxFileBytes) break;
      this.dropFile(sha256);
    }
    if (total() > this.config.maxFileBytes) throw new Refused("the Colab broker has no room for these files now. Try again when a queued job has finished");
    this.reserved += bytes;
    return () => {
      this.reserved -= bytes;
    };
  }

  async receive({ sha256, size }: Blob, chunks: AsyncIterable<Buffer>): Promise<void> {
    const draft = join(this.root, "incoming", randomUUID());
    const file = await open(draft, "wx", 0o600);
    try {
      const digest = createHash("sha256");
      for await (const chunk of chunks) {
        digest.update(chunk);
        await file.writeFile(chunk);
      }
      await file.close();
      if (digest.digest("hex") !== sha256) throw new Refused("a file changed while it was sent");
      renameSync(draft, this.path(sha256));
      this.files.set(sha256, { size, used: Date.now() });
    } catch (error) {
      await file.close().catch(() => undefined);
      rmSync(draft, { force: true });
      throw error;
    }
  }

  touch(blobs: readonly Blob[]): void {
    const now = new Date();
    for (const { sha256 } of blobs) {
      const file = this.files.get(sha256);
      if (file === undefined) throw new Refused("the Colab broker lost a file of this job. Submit it again");
      file.used = now.getTime();
      utimesSync(this.path(sha256), now, now);
    }
  }

  // Results are stored by number. The names a machine gave them never become paths here.
  resultPath(id: string, index: number | "log"): string {
    return join(this.root, "results", id, String(index));
  }

  startResult(id: string): void {
    this.dropResult(id);
    mkdirSync(join(this.root, "results", id), { mode: 0o700 });
  }

  async createResult(id: string, index: number | "log"): Promise<FileHandle> {
    return open(this.resultPath(id, index), "wx", 0o600);
  }

  async hashResult(id: string, index: number | "log"): Promise<string> {
    return hashFile(this.resultPath(id, index));
  }

  dropResult(id: string): void {
    rmSync(join(this.root, "results", id), { recursive: true, force: true });
  }

  availableUntil(job: Job): number | null {
    return job.finished === null || job.expired ? null : job.finished + this.config.resultDays * DAY;
  }

  prune(now = Date.now()): void {
    const finished = this.state.jobs.filter((job) => job.finished !== null).sort((a, b) => (b.finished ?? 0) - (a.finished ?? 0));
    const forgotten = new Set<Job>();
    let total = 0;
    let unstarted = 0;
    let changed = false;
    for (const job of finished) {
      // Jobs that never ran cost nothing, so a flood of them must not push out the ones that did.
      if ((job.finished ?? 0) < now - RECORD_DAYS * DAY || (job.started === null && ++unstarted > MAX_UNSTARTED)) forgotten.add(job);
      total += job.expired ? 0 : job.outputs.reduce((sum, { size }) => sum + size, job.log?.size ?? 0);
      if (job.expired || (!forgotten.has(job) && total <= this.config.maxResultBytes && (this.availableUntil(job) ?? 0) > now)) continue;
      this.dropResult(job.id);
      job.expired = true;
      changed = true;
    }
    if (forgotten.size > 0) this.state.jobs = this.state.jobs.filter((job) => !forgotten.has(job));
    if (changed || forgotten.size > 0) this.save();
    for (const sha256 of this.droppable()) {
      if ((this.files.get(sha256)?.used ?? 0) < now - this.config.resultDays * DAY) this.dropFile(sha256);
    }
  }
}
