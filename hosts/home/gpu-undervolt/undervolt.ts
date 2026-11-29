import { isDeepStrictEqual } from "node:util";
import { DriverError } from "./device.ts";
import type { Clock, ClockBounds, Device } from "./device.ts";
import type { ConfigResult, ExpectedConfig, LockConfig } from "./expected.ts";
import { formatLock, LactdStillRunning } from "./runtime.ts";
import type { Lact, State } from "./runtime.ts";

const CLOCKS: readonly Clock[] = ["core", "memory"];

export type Log = (line: string) => void;

interface Runtime {
  readonly gpu: Device;
  readonly lact: Lact;
  readonly state: State;
  readonly log: Log;
}

interface Recovery extends Runtime {
  readonly readLock: () => ConfigResult<LockConfig>;
}

interface Verification extends Runtime {
  readonly expected: ExpectedConfig;
}

export interface Timing {
  readonly sleep: (seconds: number) => void;
  readonly now: () => number;
}

const timing: Timing = {
  sleep: (seconds) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000); },
  now: () => performance.now() / 1000,
};

function signed(value: number): string {
  return value < 0 ? String(value) : `+${value}`;
}

function stockCurveOffset(kHz: number): string {
  const mhz = Math.floor(kHz / 1000);
  return mhz === 0 ? `${signed(kHz)} kHz` : signed(mhz);
}

function tryStep(errors: string[], name: string, step: () => void): boolean {
  try {
    step();
    return true;
  } catch (error) {
    if (!(error instanceof DriverError)) throw error;
    errors.push(`${name}: ${error.message}`);
    return false;
  }
}

function readback(
  gpu: Device, clock: Clock, pstates: readonly number[], errors: string[],
): void {
  for (const pstate of pstates) {
    const name = `${clock} offset P${pstate}`;
    tryStep(errors, `${name} unreadable`, () => {
      const offset = gpu.clockOffset(clock, pstate);
      if (offset !== 0) errors.push(`${name} reads ${signed(offset)}`);
    });
  }
}

export function resetToStock(gpu: Device, lockState: "locked" | "unknown"): {
  errors: string[];
  unlocked: boolean;
} {
  const errors: string[] = [];
  let pstates = Array.from({ length: 16 }, (_, i) => i);
  tryStep(errors, "P-states", () => { pstates = gpu.pstates(); });

  for (const clock of CLOCKS) {
    for (const pstate of pstates) {
      tryStep(errors, `${clock} offset P${pstate}`, () => { gpu.setClockOffset(clock, pstate, 0); });
    }
  }
  tryStep(errors, "curve", () => { gpu.resetCurve(); });
  tryStep(errors, "power limit", () => { gpu.resetPowerLimit(); });

  const capped: string[] = [];
  readback(gpu, "core", pstates, capped);
  tryStep(capped, "curve unreadable", () => {
    for (const [index, point] of gpu.curve()) {
      if (point.offsetKHz !== 0) capped.push(`curve point ${index} offset reads ${stockCurveOffset(point.offsetKHz)}`);
    }
  });
  errors.push(...capped);
  let unlocked = false;
  if (capped.length === 0) {
    unlocked = tryStep(errors, "clock lock", () => { gpu.unlock(); });
  } else {
    errors.push(lockState === "locked"
      ? "kept the core clock lock, which is in place, because the core offsets or curve aren't stock"
      : "didn't issue an unlock, but no core clock lock is known to be in place, and the core offsets or curve aren't stock");
  }
  readback(gpu, "memory", pstates, errors);
  return { errors, unlocked };
}

export function lock(
  { gpu, state, log }: Pick<Runtime, "gpu" | "state" | "log">, bounds: ClockBounds,
): "locked" | "unknown" {
  try {
    gpu.lock(bounds);
  } catch (error) {
    if (!(error instanceof DriverError)) throw error;
    state.forgetLock();
    log(`could not lock the core clock to ${formatLock(bounds)} MHz: ${error.message}`);
    return "unknown";
  }
  state.recordLock(bounds);
  return "locked";
}

export function problems({ gpu, state, expected }: Pick<Verification, "gpu" | "state" | "expected">): string[] {
  const found: string[] = [];
  const power = gpu.powerLimit();
  if (power !== expected.power_limit_mw) {
    found.push(`power limit ${power} mW, expected ${expected.power_limit_mw} mW`);
  }
  for (const pstate of gpu.pstates()) {
    for (const clock of CLOCKS) {
      const wanted = clock === "core" ? expected.core_offsets.get(pstate) ?? 0 : expected.memory_offset;
      const offset = gpu.clockOffset(clock, pstate);
      if (offset !== wanted) {
        found.push(`${clock} offset P${pstate} is ${signed(offset)}, expected ${signed(wanted)}`);
      }
    }
  }
  const locked = state.lockedClocks();
  if (!isDeepStrictEqual(locked, expected.locked_clocks)) {
    found.push(`recorded clock lock ${formatLock(locked)}, expected ${formatLock(expected.locked_clocks)}`);
  }
  found.push(...curveProblems(gpu.curve(), expected.curve));
  return found;
}

function curveProblems(curve: ReturnType<Device["curve"]>, expected: ExpectedConfig["curve"]): string[] {
  const found: string[] = [];
  for (const [index, point] of expected) {
    const actual = curve.get(index);
    if (!actual) {
      found.push(`curve point ${index} is missing`);
      continue;
    }
    if (actual.voltage !== point.voltage) {
      found.push(`curve point ${index} is at ${actual.voltage} mV, expected ${point.voltage} mV`);
      continue;
    }
    const offset = Math.floor(actual.offsetKHz / 1000);
    if (offset !== point.offset) {
      found.push(`curve point ${index} (${actual.voltage} mV) offset ${signed(offset)}, expected ${signed(point.offset)}`);
    }
  }
  return found;
}

type Match = { kind: "matched"; summary: string } | { kind: "mismatch"; problems: string[] };

function waitForMatch(control: Verification, clock: Timing): Match {
  const deadline = clock.now() + 45;
  for (;;) {
    let found: string[];
    try {
      found = problems(control);
      if (found.length === 0) return { kind: "matched", summary: summary(control) };
    } catch (error) {
      if (!(error instanceof DriverError)) throw error;
      found = [error.message];
    }
    if (clock.now() >= deadline) return { kind: "mismatch", problems: found };
    clock.sleep(2);
  }
}

function stopAndReset(control: Recovery): boolean {
  const { gpu, lact, state, log } = control;
  try {
    lact.stop();
  } catch (error) {
    if (!(error instanceof LactdStillRunning)) throw error;
    log(`not resetting the GPU while lactd may still write it: ${error.message}`);
    return false;
  }
  const bounds = control.readLock();
  if (bounds.kind === "invalid") {
    log(`not resetting the GPU without valid lock bounds: ${bounds.issue}`);
    return false;
  }
  const { errors, unlocked } = resetToStock(gpu, lock(control, bounds.config.locked_clocks));
  if (unlocked) state.forgetLock();
  for (const error of errors) log(`  reset: ${error}`);
  if (errors.length > 0) {
    log("the reset didn't complete; the GPU isn't confirmed stock");
    return false;
  }
  log("the GPU is back at stock clocks, offsets, curve and power limit");
  return true;
}

function summary({ gpu, state, expected }: Verification): string {
  const cap = expected.curve.entries().find(([, point]) => point.voltage === expected.cap_voltage);
  const point = cap && gpu.curve().get(cap[0]);
  if (!point) throw new DriverError(`curve is missing the ${expected.cap_voltage} mV point`);
  const memory = gpu.clockOffset("memory", 0);
  const offset = Math.floor(point.offsetKHz / 1000);
  return `lock ${formatLock(state.lockedClocks())} MHz, ${point.voltage} mV point ${point.frequency} MHz (${signed(offset)}), `
    + `memory P0 ${signed(memory)}, power limit ${Math.floor(gpu.powerLimit() / 1000)} W`;
}

function holdStock({ state, lact, log }: Pick<Runtime, "state" | "lact" | "log">): number {
  log(`${state.marker} exists: a manual reset holds the GPU at stock until the next boot or switch`);
  try {
    lact.stop();
  } catch (error) {
    if (!(error instanceof LactdStillRunning)) throw error;
    log(`lactd is running despite the manual reset: ${error.message}`);
    return 1;
  }
  return 0;
}

export function verify(
  runtime: Recovery, readExpected: () => ConfigResult<ExpectedConfig>, clock = timing,
): number {
  const { state, lact, log } = runtime;
  if (state.manualReset()) return holdStock(runtime);
  const expected = readExpected();
  if (expected.kind === "invalid") {
    log(`invalid expected configuration: ${expected.issue}`);
    return failVerification(runtime);
  }
  const control = { ...runtime, expected: expected.config };
  clock.sleep(5);
  for (const attempt of [1, 2]) {
    const result = waitForMatch(control, clock);
    if (result.kind === "matched") {
      log(`undervolt applied: ${result.summary}`);
      return 0;
    }
    log(`attempt ${attempt}: the GPU doesn't match the undervolt:`);
    for (const problem of result.problems) log(`  ${problem}`);
    if (attempt === 1) {
      log("restarting lactd to apply it again");
      if (!lact.restart()) log("systemctl restart lactd failed or timed out");
      clock.sleep(5);
    }
  }
  return failVerification(runtime);
}

function failVerification(runtime: Recovery): number {
  runtime.log("stopping lactd and resetting the GPU to stock");
  stopAndReset(runtime);
  return 1;
}

export function manualReset(control: Recovery): number {
  control.state.holdManualReset();
  control.lact.stopVerifier();
  return stopAndReset(control) ? 0 : 1;
}

export function suspend(control: Recovery): number {
  if (stopAndReset(control)) return 0;
  control.log("not sleeping: the GPU isn't confirmed stock");
  return 1;
}

export function reapply({ lact, state, log }: Pick<Runtime, "lact" | "state" | "log">): number {
  state.clearManualReset();
  const ok = lact.restart();
  if (!lact.restartVerifier() || !ok) {
    log("lactd or gpu-undervolt-verify failed; see journalctl -b -u lactd -u gpu-undervolt-verify");
    return 1;
  }
  return 0;
}

export function show(gpu: Device, state: State, log: Log): void {
  const milliwatts = gpu.powerLimit();
  const watts = Math.floor(milliwatts / 1000);
  const roundUp = milliwatts % 1000 > 500 || (milliwatts % 1000 === 500 && watts % 2 === 1);
  log(`power limit ${watts + Number(roundUp)} W`);
  for (const clock of CLOCKS) {
    log(`${clock} offsets ${gpu.pstates().map((pstate) => `P${pstate} ${signed(gpu.clockOffset(clock, pstate))}`).join(", ")}`);
  }
  log(`core lock (as last set) ${formatLock(state.lockedClocks())}`);
  log(`core voltage ${gpu.voltage()} mV`);
  log("point     mV    MHz  factory  offset");
  for (const [index, { voltage, frequency, factoryFrequency, offsetKHz }] of gpu.curve()) {
    log([
      String(index).padStart(5), String(voltage).padStart(6), String(frequency).padStart(6),
      String(factoryFrequency).padStart(8), signed(Math.floor(offsetKHz / 1000)).padStart(7),
    ].join(" "));
  }
}

export function factory(gpu: Device, log: Log): void {
  const pairs = Array.from(gpu.curve().values(), (point) => `${point.voltage}:${point.factoryFrequency}`);
  for (let i = 0; i < pairs.length; i += 8) log(pairs.slice(i, i + 8).join(" "));
}
