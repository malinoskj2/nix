import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ColabError } from "./google.ts";
import type { WebSocketLine } from "./http.ts";
import { clip, object, string } from "./protocol.ts";
import type { Log } from "./protocol.ts";
import type { Machine } from "./store.ts";
import type { Vm } from "./vm.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
// The machine's program says something every 30 seconds.
const SILENT = 3 * MINUTE;
const LONGEST_WAIT = 30 * SECOND;
const START = 2 * MINUTE;
const STARTED = "program started";
// Job code can print to this kernel too, so nothing else a machine says gets into the journal.
const SAID = /^colab-job (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ [a-z]{1,10}(?: [a-z]{1,10})?)$/gm;

interface Options {
  vm: Vm;
  machine: Machine;
  cell: string;
  pace: number;
  save: () => void;
  log: Log;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// Colab ends a machine that has no active notebook and no connection, so this keeps both for as long as the
// broker uses the machine. The cell carries on without the connection. Requests from the kernel, such as the
// ones Colab uses to hand over the account's credentials, are never answered.
export class Kernel {
  readonly vm: Vm;
  opened: number | null = null;
  dropped: number | null = null;
  heard: number | null = null;
  said: string | null = null;
  private readonly options: Options;
  private readonly stop = new AbortController();
  private line: WebSocketLine | null = null;
  private lost: Promise<void> = Promise.resolve();
  private output = "";
  private quiet: NodeJS.Timeout | undefined;
  private cell: { request: string; started: () => void; failed: (error: Error) => void } | null = null;

  constructor(options: Options) {
    this.options = options;
    this.vm = options.vm;
    this.vm.signal = this.stop.signal;
  }

  get closed(): boolean {
    return this.stop.signal.aborted;
  }

  close(): void {
    this.stop.abort(new Error("the broker is done with the machine"));
    clearTimeout(this.quiet);
    this.line?.close();
    this.line = null;
  }

  // Runs the cell in a new kernel. If the machine's program runs already, the cell joins it.
  async start(signal: AbortSignal = this.stop.signal): Promise<void> {
    this.line?.close();
    this.line = null;
    const { machine, save } = this.options;
    machine.kernel = await this.vm.startKernel();
    save();
    signal.throwIfAborted();
    await this.connect(machine.kernel);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(START)]);
    let abort = (): void => undefined;
    try {
      await new Promise<void>((started, failed) => {
        const request = randomUUID();
        this.cell = { request, started, failed };
        abort = () => {
          failed(toError(limit.reason));
        };
        limit.addEventListener("abort", abort);
        if (this.line === null) failed(new Error("the machine closed the connection"));
        this.line?.send(JSON.stringify({
          header: { msg_id: request, session: machine.id, username: "broker", date: new Date().toISOString(), msg_type: "execute_request", version: "5.3" },
          parent_header: {}, metadata: {}, channel: "shell", buffers: [],
          content: { code: this.options.cell, silent: false, store_history: false, user_expressions: {}, allow_stdin: false, stop_on_error: true },
        }));
      });
    } finally {
      limit.removeEventListener("abort", abort);
      this.cell = null;
    }
  }

  // Goes on until close(). Losing the connection doesn't disturb a job.
  async keep(): Promise<void> {
    const { machine, log, pace } = this.options;
    let refused: string | null = null;
    for (let delay = SECOND; !this.closed; delay = Math.min(delay * 2, LONGEST_WAIT)) {
      try {
        if (this.line === null) await this.join(delay > SECOND);
        refused = null;
        const since = Date.now();
        await this.lost;
        if (Date.now() - since > MINUTE * pace) delay = SECOND / 2;
      } catch (error) {
        if (this.closed) return;
        const { message } = toError(error);
        if (message !== refused) log({ event: "kernel", machine: machine.id, state: "refused", error: clip(message) });
        refused = message;
      }
      await sleep(delay * pace, undefined, { signal: this.stop.signal }).catch(() => undefined);
    }
  }

  private async join(again: boolean): Promise<void> {
    if (again) await this.vm.refresh();
    const { kernel } = this.options.machine;
    if (kernel !== null) {
      try {
        await this.vm.findKernel(kernel);
        await this.connect(kernel);
        return;
      } catch (error) {
        if (!(error instanceof ColabError && error.reason === "MISSING")) throw error;
      }
    }
    await this.start();
  }

  private async connect(kernel: string): Promise<void> {
    const { machine, log, pace } = this.options;
    let over: Error | null = null;
    let release = (): void => undefined;
    const lost = new Promise<void>((resolve) => {
      release = resolve;
    });
    let line: WebSocketLine | null = null;
    const drop = (error: Error): void => {
      if (over !== null) return;
      over = error;
      clearTimeout(this.quiet);
      line?.close();
      if (this.line === line) this.line = null;
      release();
      this.cell?.failed(error);
      if (line === null || this.closed) return;
      this.dropped = Date.now();
      log({
        event: "kernel", machine: machine.id, state: "dropped", error: clip(error.message), said: this.said,
        seconds: Math.round((this.dropped - (this.opened ?? this.dropped)) / SECOND), silentSeconds: Math.round((this.dropped - (this.heard ?? this.dropped)) / SECOND),
      });
    };
    const expect = (): void => {
      clearTimeout(this.quiet);
      this.quiet = setTimeout(() => {
        drop(new Error("the machine said nothing for three minutes"));
      }, SILENT * pace);
    };
    this.output = "";
    // The same session each time, so the notebook server hands over what was said in between.
    line = await this.vm.openKernel(kernel, machine.id, {
      closed: drop,
      text: (data) => {
        if (over !== null || this.closed) return;
        this.heard = Date.now();
        expect();
        this.hear(data);
      },
    });
    if (over !== null || this.closed) {
      line.close();
      throw over ?? toError(this.stop.signal.reason);
    }
    this.line = line;
    this.lost = lost;
    this.opened = Date.now();
    expect();
    log({ event: "kernel", machine: machine.id, state: "open" });
  }

  private hear(data: string): void {
    const message = object(JSON.parse(data));
    const type = object(message["header"])["msg_type"];
    const content = object(message["content"]);
    if (type === "stream") this.listen(string(content["text"]));
    const { cell } = this;
    if (cell === null || object(message["parent_header"])["msg_id"] !== cell.request) return;
    if (type === "error") cell.failed(new Error(clip(`${string(content["ename"])}: ${string(content["evalue"])}`)));
    if (type === "status" && content["execution_state"] === "idle") cell.failed(new Error("the machine's program didn't start"));
  }

  private listen(text: string): void {
    const { machine, log } = this.options;
    const output = (this.output + text).slice(-10_000);
    const end = output.lastIndexOf("\n") + 1;
    this.output = output.slice(end);
    const lines = output.slice(0, end);
    if (lines.includes(STARTED)) this.cell?.started();
    for (const [, said = ""] of lines.matchAll(SAID)) {
      if (said.includes("releasing") && this.said?.includes("releasing") !== true) log({ event: "releasing", machine: machine.id, said });
      this.said = said;
    }
  }
}
