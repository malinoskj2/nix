import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { problems, resetToStock, verify } from "../undervolt.ts";
import { EXPECTED, fakeTime, PSTATES, System } from "./system.ts";

const restart = "restart lactd.service";
const stock = "the GPU is back at stock clocks, offsets, curve and power limit";
const keptLock = "kept the core clock lock, which is in place, because the core offsets or curve aren't stock";
const refusedReset = "not resetting the GPU while lactd may still write it";

function applied(test: TestContext): System {
  const system = new System(test);
  system.startLactd();
  system.lactd = false;
  system.curveWritten = false;
  system.gpu.writes.length = 0;
  return system;
}

void describe("verification", () => {
  void test("accepts the applied curve without restarting lactd", (t) => {
    const system = new System(t);
    system.startVerifier();
    assert.equal(system.verifier, "active");
    assert.match(system.lines.at(-1) ?? "", /900 mV point 2895 MHz \(\+893\)/u);
    assert.ok(!system.calls.includes(restart));
  });

  void test("recovers when restart completes a partial apply", (t) => {
    const system = new System(t, { failAfterMemory: [true, false] });
    system.startVerifier();
    assert.equal(system.verifier, "active");
    assert.ok(system.calls.includes(restart));
    assert.ok(system.lines.includes("  curve point 2 (900 mV) offset +0, expected +893"));
  });

  void test("resets to stock when both attempts fail after the memory write", (t) => {
    const system = new System(t, { failAfterMemory: [true, true] });
    system.startVerifier();
    assert.equal(system.verifier, "failed");
    assert.equal(system.lactd, false);
    assert.ok(system.gpu.stock());
    assert.equal(system.lines.at(-1), stock);
  });

  void test("skips reset writes when lactd will not stop", (t) => {
    const system = new System(t, { failAfterMemory: [true, true], stopWorks: false });
    system.startVerifier();
    assert.equal(system.verifier, "failed");
    assert.equal(system.lactd, true);
    assert.deepEqual(system.gpu.writes.filter((write) => write !== "lock"), []);
    assert.ok(system.lines.some((line) => line.startsWith(refusedReset)));
  });

  void test("fails verification when a curve point moves to another voltage", (t) => {
    const system = new System(t);
    system.startLactd();
    const expected = { ...EXPECTED, curve: new Map(EXPECTED.curve).set(2, { voltage: 905, offset: 893 }) };
    const status = verify(system, () => ({ kind: "valid", config: expected }), fakeTime());
    assert.equal(status, 1);
    assert.ok(system.lines.includes("  curve point 2 is at 900 mV, expected 905 mV"));
    assert.ok(system.gpu.stock());
  });
});

void describe("offset readback", () => {
  void test("expects the memory offset written to P0 in every P-state", (t) => {
    const system = new System(t);
    system.startVerifier();
    assert.deepEqual(PSTATES.map((state) => system.gpu.clockOffset("memory", state)), [500, 500, 500, 500, 500]);
    assert.equal(system.verifier, "active");
    assert.ok(!system.calls.includes(restart));
  });

  void test("reports a memory offset missing from a P-state", (t) => {
    const system = new System(t);
    system.startLactd();
    system.gpu.offsets.memory.set(3, 0);
    assert.ok(problems(system).includes("memory offset P3 is +0, expected +500"));
  });

  void test("compares core offsets per P-state", (t) => {
    const system = new System(t);
    system.startLactd();
    system.gpu.offsets.core.set(1, 15);
    assert.deepEqual(problems(system), ["core offset P1 is +15, expected +0"]);
  });
});

void describe("manual reset", () => {
  void test("holds stock after resume", (t) => {
    const system = new System(t);
    system.startVerifier();
    assert.equal(system.verifier, "active");
    assert.equal(system.manualReset(), 0);
    assert.ok(system.gpu.stock());
    system.sleep();
    assert.equal(system.lactd, false);
    assert.ok(system.gpu.stock());
  });

  void test("the verifier honors the marker without restarting or writing clocks", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.manualReset();
    system.calls.length = 0;
    system.gpu.writes.length = 0;
    system.startVerifier();
    assert.equal(system.verifier, "active");
    assert.ok(!system.calls.includes(restart));
    assert.deepEqual(system.gpu.writes, []);
    assert.equal(system.lactd, false);
  });

  void test("keeps the marker and skips reset when lactd fails to stop", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.stopWorks = false;
    system.gpu.writes.length = 0;
    assert.equal(system.manualReset(), 1);
    assert.ok(existsSync(system.state.marker));
    assert.deepEqual(system.gpu.writes, []);
  });
});

void describe("lactd cleanup", () => {
  void test("holds the helper's clock lock if curve reset fails", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.gpu.failing.add("setControl");
    assert.equal(system.manualReset(), 1);
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    assert.ok(!system.gpu.writes.includes("lactd unlock"));
    assert.ok(!system.gpu.writes.includes("unlock"));
    assert.ok(system.lines.includes(`  reset: ${keptLock}`));
  });

  void test("locks again immediately after lactd releases its own lock", (t) => {
    const system = new System(t, { lactOwnsLock: true });
    system.startVerifier();
    system.gpu.failing.add("setControl");
    system.gpu.writes.length = 0;
    assert.equal(system.manualReset(), 1);
    const writes = system.gpu.writes;
    const lastCleanup = writes.lastIndexOf("lactd unlock");
    assert.ok(lastCleanup >= 0);
    assert.equal(writes[lastCleanup + 1], "lock");
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    assert.ok(!writes.includes("unlock"));
  });

  void test("reports the lock is unknown if setting it again failed", (t) => {
    const system = new System(t, { lactOwnsLock: true });
    system.startVerifier();
    system.gpu.failing.add("setControl").add("lock");
    assert.equal(system.manualReset(), 1);
    assert.equal(system.gpu.locked, null);
    assert.ok(!system.gpu.writes.includes("unlock"));
    assert.ok(system.lines.some((line) => line.includes("didn't issue an unlock, but no core clock lock is known")));
    assert.ok(!system.lines.some((line) => line.includes(keptLock)));
  });

  void test("lactd applies no curve if it cannot set the lock", (t) => {
    const system = new System(t);
    system.gpu.failing.add("lock");
    system.startVerifier();
    assert.equal(system.verifier, "failed");
    assert.equal(system.curveWritten, false);
    assert.deepEqual(system.gpu.curveOffsets, [0, 0, 0, 0]);
  });
});

void describe("sleep", () => {
  void test("relocks the GPU before lactd applies the curve after resume", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.gpu.writes.length = 0;
    assert.equal(system.sleep(), 0);
    assert.equal(system.verifier, "active");
    assert.equal(system.lactd, true);
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    const writes = system.gpu.writes;
    assert.ok(!writes.includes("uncapped curve"));
    assert.ok(writes.lastIndexOf("lock") > writes.indexOf("unlock"));
    assert.ok(writes.lastIndexOf("lock") < writes.indexOf("lactd curve"));
  });

  void test("resets to stock and fails verification if resume cannot relock", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.sleep({ relockFails: true });
    assert.equal(system.verifier, "failed");
    assert.equal(system.lactd, false);
    assert.equal(system.curveWritten, false);
    assert.ok(!system.gpu.writes.includes("uncapped curve"));
    assert.ok(system.gpu.stock());
    assert.ok(system.lines.some((line) => line.startsWith("could not lock the core clock")));
    assert.ok(system.lines.includes("  recorded clock lock None, expected [180, 2895]"));
  });

  void test("suspends with the GPU at stock and clears the lock record", (t) => {
    const system = new System(t);
    system.startVerifier();
    assert.equal(system.sleep({ lockLost: false, resume: false }), 0);
    assert.ok(system.gpu.stock());
    assert.equal(system.state.lockedClocks(), null);
    assert.equal(system.lines.at(-1), stock);
  });

  void test("keeps the lock and aborts sleep if curve reset fails", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.gpu.failing.add("setControl");
    assert.equal(system.sleep(), 1);
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    assert.deepEqual(system.state.lockedClocks(), [180, 2895]);
    assert.ok(!system.gpu.writes.includes("unlock"));
    assert.ok(!system.gpu.writes.includes("uncapped curve"));
    assert.ok(system.lines.includes("not sleeping: the GPU isn't confirmed stock"));
  });

  void test("aborts sleep when lactd keeps running", (t) => {
    const system = new System(t);
    system.startVerifier();
    system.stopWorks = false;
    system.gpu.writes.length = 0;
    assert.equal(system.sleep(), 1);
    assert.equal(system.lactd, true);
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    assert.ok(system.gpu.writes.includes("lactd curve"));
    assert.ok(!system.gpu.writes.includes("uncapped curve"));
    assert.ok(system.lines.some((line) => line.startsWith(refusedReset)));
  });
});

void describe("reset to stock", () => {
  void test("unlocks after the core offsets and curve read back at stock", (t) => {
    const system = applied(t);
    assert.deepEqual(resetToStock(system.gpu, "locked"), { errors: [], unlocked: true });
    assert.ok(system.gpu.stock());
    assert.equal(system.gpu.writes.at(-1), "unlock");
  });

  void test("resets curve, power and offsets even if P-state enumeration fails", (t) => {
    const system = applied(t);
    system.gpu.power = 400000;
    system.gpu.failing.add("pstates");
    assert.ok(resetToStock(system.gpu, "locked").errors.length > 0);
    assert.deepEqual(system.gpu.curveOffsets, [0, 0, 0, 0]);
    assert.equal(system.gpu.power, 575000);
    assert.ok([...system.gpu.offsets.core.values(), ...system.gpu.offsets.memory.values()].every((offset) => offset === 0));
  });

  void test("holds the lock if curve reset fails", (t) => {
    const system = applied(t);
    system.gpu.failing.add("setControl");
    assert.ok(resetToStock(system.gpu, "locked").errors.includes(keptLock));
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    assert.ok(!system.gpu.writes.includes("unlock"));
  });

  void test("holds the lock if core offsets read back nonzero", (t) => {
    const system = applied(t);
    system.gpu.offsets.core.set(0, 100);
    system.gpu.failing.add("setOffset");
    assert.ok(resetToStock(system.gpu, "locked").errors.includes("core offset P0 reads +100"));
    assert.deepEqual(system.gpu.locked, [180, 2895]);
    assert.deepEqual(system.gpu.curveOffsets, [0, 0, 0, 0]);
  });

  void test("reports an unconfirmed partial reset as failure", (t) => {
    const system = new System(t, { failAfterMemory: [true, true] });
    system.gpu.failing.add("setControl");
    system.startVerifier();
    assert.equal(system.verifier, "failed");
    assert.ok(system.lines.includes("the reset didn't complete; the GPU isn't confirmed stock"));
    assert.ok(!system.lines.includes(stock));
  });
});
