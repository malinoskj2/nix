import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createFixture, fixtureLibrary, invokeFixture } from "./native-fixture.ts";

function nativeFixture(t: TestContext): { library: string; dir: string } {
  const library = fixtureLibrary(t);
  const dir = mkdtempSync(join(tmpdir(), "gpu-undervolt-native-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return { library, dir };
}

function assertCallOrder(trace: readonly string[], calls: readonly string[]): void {
  let position = -1;
  for (const call of calls) {
    const next = trace.indexOf(call, position + 1);
    assert.ok(next > position, `expected ${call} after position ${position}`);
    position = next;
  }
}

void test("native ABI and CLI against a fake driver and systemctl", (t) => {
  const { library, dir } = nativeFixture(t);

  const inspect = createFixture(dir, { lock: "[180, 2895]" });
  const show = invokeFixture(library, "show", inspect);
  assert.deepEqual(show, {
    status: 0, stderr: "", stdout: [
      "power limit 574 W",
      "core offsets P0 +0, P1 -15, P3 +0",
      "memory offsets P0 +500, P1 +500, P3 +500",
      "core lock (as last set) [180, 2895]",
      "core voltage 900 mV",
      "point     mV    MHz  factory  offset",
      "    0    880   1309     1700    -391",
      "    1    890   2220     1830    +390",
      "    2    900   2895     2002    +893",
      "    3    910   2895     2092    +803",
      "",
    ].join("\n"),
  });
  assert.deepEqual(invokeFixture(library, "factory", createFixture(dir)), {
    status: 0, stderr: "", stdout: "880:1700 890:1830 900:2002 910:2092\n",
  });

  const locking = createFixture(dir);
  assert.equal(invokeFixture(library, "lock", locking).status, 0);
  assert.equal(locking.snapshot().lock, "[180, 2895]");
  const failedLock = createFixture(dir, { driverMode: "lock", lock: "[1, 2]" });
  assert.deepEqual(invokeFixture(library, "lock", failedLock), {
    status: 1, stderr: "",
    stdout: "could not lock the core clock to [180, 2895] MHz: nvmlDeviceSetGpuLockedClocks failed with NVML status 999\n",
  });
  assert.equal(failedLock.snapshot().lock, null);

  const verification = createFixture(dir, { lock: "[180, 2895]" });
  assert.deepEqual(invokeFixture(library, "verify", verification), {
    status: 0, stderr: "",
    stdout: "undervolt applied: lock [180, 2895] MHz, 900 mV point 2895 MHz (+893), memory P0 +500, power limit 574 W\n",
  });
  assert.ok(!verification.snapshot().trace.some((line) => line.startsWith("systemctl")));

  const reset = createFixture(dir);
  assert.deepEqual(invokeFixture(library, "reset", reset), {
    status: 0, stderr: "", stdout: "the GPU is back at stock clocks, offsets, curve and power limit\n",
  });
  const resetState = reset.snapshot();
  assert.equal(resetState.marker, true);
  assert.equal(resetState.lock, null);
  assert.deepEqual(resetState.trace.filter((line) => line.startsWith("systemctl")), [
    "systemctl stop gpu-undervolt-verify.service", "systemctl stop lactd.service", "systemctl is-active lactd.service",
  ]);
  const unlock = resetState.trace.indexOf("nvmlDeviceResetGpuLockedClocks");
  assert.ok(resetState.trace.indexOf("nvmlDeviceSetPowerManagementLimit") < unlock);
  assert.ok(resetState.trace.lastIndexOf("curve_control") < unlock);
  assert.ok(resetState.trace.lastIndexOf("nvmlDeviceGetClockOffsets") > unlock);

  const active = createFixture(dir, { serviceMode: "active" });
  const blocked = invokeFixture(library, "suspend", active);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /lactd is active\nnot sleeping: the GPU isn't confirmed stock/u);
  assert.equal(active.snapshot().marker, false);
  assert.ok(!active.snapshot().trace.includes("nvmlDeviceSetGpuLockedClocks"));

  const failing = createFixture(dir, { driverMode: "curve", serviceMode: "failed" });
  const suspend = invokeFixture(library, "suspend", failing);
  assert.equal(suspend.status, 1);
  assert.match(suspend.stdout, /reset: curve: NvAPI call 0x733e009 failed with status 999/u);
  assert.match(suspend.stdout, /kept the core clock lock, which is in place/u);
  assert.equal(failing.snapshot().lock, "[180, 2895]");
  assert.ok(!failing.snapshot().trace.includes("nvmlDeviceResetGpuLockedClocks"));

  const reapply = createFixture(dir, { marker: true, serviceMode: "restart-fails", driverMode: "init" });
  const retry = invokeFixture(library, "reapply", reapply);
  assert.equal(retry.status, 1);
  assert.match(retry.stdout, /lactd or gpu-undervolt-verify failed/u);
  assert.deepEqual(reapply.snapshot(), {
    trace: ["systemctl restart lactd.service", "systemctl restart gpu-undervolt-verify.service"],
    lock: null, marker: false,
  });
});

void test("invalid verification fields stop LACT and restore stock without reapplying", (t) => {
  const { library, dir } = nativeFixture(t);
  for (const [field, value] of [
    ["power_limit_mw", "574500"],
    ["cap_voltage", 901],
    ["core_offsets", { "0x1": -15 }],
  ] as const) {
    const fixture = createFixture(dir, { lock: "[180, 2895]", expectedOverrides: { [field]: value } });
    const result = invokeFixture(library, "verify", fixture);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.startsWith(`invalid expected configuration: ${field}`));
    assert.ok(result.stdout.endsWith("the GPU is back at stock clocks, offsets, curve and power limit\n"));
    const { trace, lock, marker } = fixture.snapshot();
    assert.equal(lock, null);
    assert.equal(marker, false);
    assert.deepEqual(trace.filter((call) => call.startsWith("systemctl")), [
      "systemctl stop lactd.service",
      "systemctl is-active lactd.service",
    ]);
    assertCallOrder(trace, [
      "systemctl is-active lactd.service", "nvmlDeviceSetGpuLockedClocks", "nvmlDeviceSetClockOffsets",
      "set_curve_control", "nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit",
      "nvmlDeviceResetGpuLockedClocks",
    ]);
  }
});

void test("reset holds the marker and stops both units before refusing missing lock bounds", (t) => {
  const { library, dir } = nativeFixture(t);
  const fixture = createFixture(dir, {
    lock: "[180, 2895]", expectedOverrides: { locked_clocks: undefined }, requireMarkerOnStop: true,
  });
  const result = invokeFixture(library, "reset", fixture);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^not resetting the GPU without valid lock bounds: locked_clocks:/u);
  const { trace, lock, marker } = fixture.snapshot();
  assert.equal(lock, "[180, 2895]");
  assert.equal(marker, true);
  assert.deepEqual(trace.slice(6), [
    "systemctl stop gpu-undervolt-verify.service", "systemctl stop lactd.service", "systemctl is-active lactd.service",
  ]);
});

void test("suspend confirms LACT stopped before using lock bounds", (t) => {
  const { library, dir } = nativeFixture(t);
  for (const serviceMode of ["active", "inactive"] as const) {
    const fixture = createFixture(dir, { serviceMode, expectedOverrides: { locked_clocks: undefined } });
    const result = invokeFixture(library, "suspend", fixture);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    const reason = serviceMode === "active" ? "lactd is active" : "not resetting the GPU without valid lock bounds";
    assert.ok(result.stdout.includes(reason));
    assert.ok(result.stdout.endsWith("not sleeping: the GPU isn't confirmed stock\n"));
    const { trace, lock, marker } = fixture.snapshot();
    assert.equal(lock, null);
    assert.equal(marker, false);
    assert.deepEqual(trace.slice(6), ["systemctl stop lactd.service", "systemctl is-active lactd.service"]);
  }
});

void test("decimal P-state aliases use the same offsets as canonical keys", (t) => {
  const { library, dir } = nativeFixture(t);
  const fixture = createFixture(dir, {
    lock: "[180, 2895]",
    expectedOverrides: { core_offsets: { " +01 ": -15 }, curve: { " +02 ": { voltage: 900, offset: 893 } } },
  });
  const result = invokeFixture(library, "verify", fixture);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^undervolt applied:/u);
  assert.ok(!fixture.snapshot().trace.some((call) => call.startsWith("systemctl")));
});

void test("ambiguous and invalid indexed overrides enter guarded recovery", (t) => {
  const { library, dir } = nativeFixture(t);
  const cap = { voltage: 900, offset: 893 };
  const cases: { field: string; value: unknown; issue: string }[] = [
    { field: "core_offsets", value: { "+1": -15, 1: 20 }, issue: "duplicate decimal index 1" },
    { field: "core_offsets", value: { "+1": 20, 1: -15 }, issue: "duplicate decimal index 1" },
    { field: "core_offsets", value: { "+1": -15, 1: -15 }, issue: "duplicate decimal index 1" },
    { field: "core_offsets", value: { ["__proto__"]: 15, 1: -15 }, issue: "__proto__: expected a decimal index" },
    { field: "core_offsets", value: { constructor: 15, 1: -15 }, issue: "constructor: expected a decimal index" },
    { field: "curve", value: { "+2": { ...cap, offset: 10 }, 2: cap }, issue: "duplicate decimal index 2" },
    { field: "curve", value: { ["__proto__"]: cap, 2: cap }, issue: "__proto__: expected a decimal index" },
    { field: "curve", value: { constructor: cap, 2: cap }, issue: "constructor: expected a decimal index" },
  ];

  for (const { field, value, issue } of cases) {
    const fixture = createFixture(dir, { lock: "[180, 2895]", expectedOverrides: { [field]: value } });
    const result = invokeFixture(library, "verify", fixture);
    assert.equal(result.status, 1, `${field}: ${JSON.stringify(value)}`);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.startsWith(`invalid expected configuration: ${field}.`));
    assert.ok(result.stdout.includes(issue));
    assert.ok(result.stdout.endsWith("the GPU is back at stock clocks, offsets, curve and power limit\n"));

    const { trace, marker, lock } = fixture.snapshot();
    assert.equal(marker, false);
    assert.equal(lock, null);
    assert.deepEqual(trace.filter((call) => call.startsWith("systemctl")), [
      "systemctl stop lactd.service", "systemctl is-active lactd.service",
    ]);
    assert.equal(trace.indexOf("systemctl stop lactd.service"), 6);
    assertCallOrder(trace, [
      "systemctl is-active lactd.service", "nvmlDeviceSetGpuLockedClocks", "nvmlDeviceSetClockOffsets",
      "set_curve_control", "nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit",
      "curve_control", "nvmlDeviceResetGpuLockedClocks",
    ]);
  }
});

void test("an unavailable curve setter preserves best-effort cleanup", (t) => {
  const { library, dir } = nativeFixture(t);
  const fixture = createFixture(dir, { driverMode: "missing-set-control" });
  const result = invokeFixture(library, "suspend", fixture);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /reset: curve: NvAPI call 0x733e009 is unavailable/u);
  assert.match(result.stdout, /the reset didn't complete/u);
  const { trace, lock } = fixture.snapshot();
  assertCallOrder(trace, [
    "query 0x733e009", "nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit", "curve_control",
  ]);
  assert.ok(!trace.includes("nvmlDeviceResetGpuLockedClocks"));
  assert.equal(lock, "[180, 2895]");
});

void test("a residual sub-MHz curve offset prevents unlock", (t) => {
  const { library, dir } = nativeFixture(t);
  const fixture = createFixture(dir, { driverMode: "residual-khz" });
  const result = invokeFixture(library, "suspend", fixture);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /curve point 2 offset reads \+999 kHz/u);
  assert.match(result.stdout, /kept the core clock lock/u);
  assert.ok(!fixture.snapshot().trace.includes("nvmlDeviceResetGpuLockedClocks"));
  assert.equal(fixture.snapshot().lock, "[180, 2895]");
});

void test("a non-stock power readback fails reset but does not prevent unlock", (t) => {
  const { library, dir } = nativeFixture(t);
  const fixture = createFixture(dir, { driverMode: "power-stuck" });
  const result = invokeFixture(library, "suspend", fixture);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /power limit: reads 574500 mW, expected stock 575000 mW/u);
  assert.match(result.stdout, /the reset didn't complete/u);
  const { trace, lock } = fixture.snapshot();
  assertCallOrder(trace, ["nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit", "nvmlDeviceResetGpuLockedClocks"]);
  assert.equal(lock, null);
});

void test("a read failure in the verification summary is retried with the rest of verification", (t) => {
  const { library, dir } = nativeFixture(t);
  const transient = createFixture(dir, { lock: "[180, 2895]", driverMode: "summary-power-once" });
  const recovered = invokeFixture(library, "verify", transient);
  assert.equal(recovered.status, 0);
  assert.match(recovered.stdout, /^undervolt applied:/u);
  assert.ok(!transient.snapshot().trace.some((call) => call.startsWith("systemctl")));

  const persistent = createFixture(dir, { lock: "[180, 2895]", driverMode: "summary-power" });
  const failed = invokeFixture(library, "verify", persistent);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /nvmlDeviceGetPowerManagementLimit failed with NVML status 999/u);
  assert.match(failed.stdout, /the GPU is back at stock/u);
  const { trace, lock } = persistent.snapshot();
  assertCallOrder(trace, [
    "systemctl restart lactd.service", "systemctl stop lactd.service", "systemctl is-active lactd.service",
    "nvmlDeviceSetGpuLockedClocks", "nvmlDeviceResetGpuLockedClocks",
  ]);
  assert.equal(lock, null);
});

void test("argument errors and help do not open the driver", () => {
  const main = fileURLToPath(new URL("../main.ts", import.meta.url));
  const missing = spawnSync(process.execPath, [main, "show"], { encoding: "utf8", timeout: 5000 });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /the following arguments are required: --expected/u);
  const help = spawnSync(process.execPath, [main, "suspend", "--help"], { encoding: "utf8", timeout: 5000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: gpu-undervolt suspend \[-h\]/u);
});
