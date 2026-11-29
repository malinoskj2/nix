import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { DriverError } from "../device.ts";
import type { Clock, ClockBounds, CurvePoint, Device } from "../device.ts";
import { readExpectedConfig } from "../expected.ts";
import { Lact, State } from "../runtime.ts";
import type { RunSystemctl } from "../runtime.ts";
import { lock, manualReset, suspend, verify } from "../undervolt.ts";
import type { Timing } from "../undervolt.ts";

export const PSTATES = [0, 1, 3, 5, 8];
const FACTORY_POINTS = [
  { voltage: 880, frequency: 1700, offset: 390 },
  { voltage: 890, frequency: 1830, offset: 390 },
  { voltage: 900, frequency: 2002, offset: 893 },
  { voltage: 910, frequency: 2092, offset: 803 },
];

export const EXPECTED_JSON = {
  cap_voltage: 900,
  power_limit_mw: 575000,
  core_offsets: {},
  memory_offset: 500,
  locked_clocks: [180, 2895],
  curve: Object.fromEntries(FACTORY_POINTS.map((point, index) => [
    index, { voltage: point.voltage, offset: point.offset },
  ])),
};

const fixtureConfig = readExpectedConfig(EXPECTED_JSON);
if (fixtureConfig.kind === "invalid") throw new Error(fixtureConfig.issue);

export const EXPECTED = fixtureConfig.config;

class Card implements Device {
  power = 575000;
  readonly offsets = { core: new Map<number, number>(), memory: new Map<number, number>() };
  locked: ClockBounds | null = null;
  curveOffsets = FACTORY_POINTS.map(() => 0);
  readonly failing = new Set<string>();
  readonly writes: string[] = [];

  constructor() {
    this.clearOffsets();
  }

  clearOffsets(): void {
    for (const pstate of PSTATES) {
      this.offsets.core.set(pstate, 0);
      this.offsets.memory.set(pstate, 0);
    }
  }

  check(call: string): void {
    if (this.failing.has(call)) throw new DriverError(`${call} failed`);
  }

  pstates(): number[] {
    this.check("pstates");
    return [...PSTATES];
  }

  powerLimit(): number {
    return this.power;
  }

  clockOffset(clock: Clock, pstate: number): number {
    const offset = this.offsets[clock].get(pstate);
    if (offset === undefined) throw new DriverError("unsupported P-state");
    return offset;
  }

  writeOffset(clock: Clock, pstate: number, offset: number): void {
    for (const state of clock === "memory" ? PSTATES : [pstate]) this.offsets[clock].set(state, offset);
  }

  setClockOffset(clock: Clock, pstate: number, offset: number): void {
    this.check("setOffset");
    this.clockOffset(clock, pstate);
    this.writes.push(`offset ${clock} P${pstate}`);
    this.writeOffset(clock, pstate, offset);
  }

  voltage(): number {
    return 900;
  }

  curve(): ReadonlyMap<number, CurvePoint> {
    return new Map(FACTORY_POINTS.map(({ voltage, frequency }, index) => {
      const offset = this.curveOffsets[index];
      if (offset === undefined) throw new Error(`fixture is missing curve point ${index}`);
      return [index, { voltage, frequency: frequency + offset, factoryFrequency: frequency, offsetKHz: offset * 1000 }];
    }));
  }

  resetCurve(): void {
    this.check("setControl");
    this.writes.push("curve");
    this.curveOffsets.fill(0);
  }

  resetPowerLimit(): void {
    this.writes.push("power");
    this.power = 575000;
  }

  lock(bounds: ClockBounds): void {
    this.check("lock");
    this.writes.push("lock");
    this.locked = bounds;
  }

  unlock(): void {
    this.writes.push("unlock");
    this.locked = null;
  }

  stock(): boolean {
    return this.locked === null && this.curveOffsets.every((offset) => offset === 0)
      && [...this.offsets.core.values(), ...this.offsets.memory.values()].every((offset) => offset === 0);
  }
}

interface BootOptions {
  readonly failAfterMemory?: readonly boolean[];
  readonly stopWorks?: boolean;
  readonly lactOwnsLock?: boolean;
}

export function fakeTime(): Timing {
  let time = 0;
  return { sleep: (seconds) => { time += seconds; }, now: () => time };
}

export class System {
  readonly gpu = new Card();
  readonly state: State;
  readonly lact: Lact;
  readonly lines: string[] = [];
  readonly calls: string[] = [];
  readonly expected = EXPECTED;
  readonly readLock = () => ({ kind: "valid", config: EXPECTED } as const);
  readonly log = (line: string): void => { this.lines.push(line); };
  readonly failAfterMemory: boolean[];
  readonly lactOwnsLock: boolean;
  stopWorks: boolean;
  lactd = false;
  curveWritten = false;
  verifier: "active" | "failed" | null = null;

  constructor(test: TestContext, options: BootOptions = {}) {
    const temp = mkdtempSync(join(tmpdir(), "gpu-undervolt-"));
    test.after(() => { rmSync(temp, { force: true, recursive: true }); });
    this.state = new State(join(temp, "gpu-undervolt"));
    this.failAfterMemory = [...options.failAfterMemory ?? []];
    this.stopWorks = options.stopWorks ?? true;
    this.lactOwnsLock = options.lactOwnsLock ?? false;
    this.lact = new Lact(this.run);
  }

  startLactd(): void {
    if (this.lactd || this.state.manualReset() || lock(this, EXPECTED.locked_clocks) !== "locked") return;
    this.lactd = true;
    this.apply();
  }

  private apply(): void {
    this.gpu.power = 575000;
    if (this.lactOwnsLock) this.gpu.locked = EXPECTED.locked_clocks;
    this.gpu.writeOffset("memory", 0, 500);
    if (this.failAfterMemory.shift()) return;
    if (this.gpu.locked === null) this.gpu.writes.push("uncapped curve");
    this.gpu.writes.push("lactd curve");
    this.gpu.curveOffsets = FACTORY_POINTS.map((point) => point.offset);
    this.curveWritten = true;
  }

  private resetClocks(): void {
    this.gpu.clearOffsets();
    if (this.lactOwnsLock) {
      this.gpu.writes.push("lactd unlock");
      this.gpu.locked = null;
    }
    if (this.curveWritten && !this.gpu.failing.has("setControl")) {
      this.gpu.curveOffsets.fill(0);
      this.curveWritten = false;
    }
  }

  private stopLactd(): void {
    this.resetClocks();
    this.resetClocks();
    this.lactd = false;
  }

  private readonly run: RunSystemctl = ([action, unit], timeout) => {
    this.calls.push(`${action} ${unit}`);
    if (timeout > 60) throw new Error(`unexpected timeout: ${timeout}`);
    if (unit === "lactd.service") return this.runLactd(action);
    if (action === "stop") {
      this.verifier = null;
      return { status: 0, stdout: "" };
    }
    throw new Error(`unexpected systemctl call: ${action} ${unit}`);
  };

  private runLactd(action: Parameters<RunSystemctl>[0][0]): ReturnType<RunSystemctl> {
    switch (action) {
      case "restart":
        if (this.lactd) this.stopLactd();
        this.startLactd();
        return { status: 0, stdout: "" };
      case "stop":
        if (!this.stopWorks) return { status: null, stdout: "" };
        if (this.lactd) this.stopLactd();
        return { status: 0, stdout: "" };
      case "is-active":
        return this.lactd ? { status: 0, stdout: "active" } : { status: 3, stdout: "inactive" };
    }
  }

  startVerifier(): void {
    this.startLactd();
    this.verifier = verify(this, () => fixtureConfig, fakeTime()) === 0 ? "active" : "failed";
  }

  manualReset(): number {
    return manualReset(this);
  }

  sleep({ lockLost = true, relockFails = false, resume = true } = {}): number {
    const status = suspend(this);
    const slept = status === 0;
    if (slept && lockLost) this.gpu.locked = null;
    if (relockFails) this.gpu.failing.add("lock");
    if (this.lactd) {
      this.resetClocks();
      this.apply();
    }
    if (slept && resume && !this.state.manualReset() && this.verifier === "active") this.startVerifier();
    return status;
  }
}
