import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

const tool = process.env.GPU_UNDERVOLT;
const driver = process.env.FAKE_DRIVER;
const stock = "the GPU is back at stock clocks, offsets, curve and power limit\n";
const EXPECTED = {
  cap_voltage: 900, power_limit_mw: 574500, core_offsets: { 1: -15 }, memory_offset: 500, locked_clocks: [180, 2895],
  curve: {
    0: { voltage: 880, offset: -391 }, 1: { voltage: 890, offset: 390 },
    2: { voltage: 900, offset: 893 }, 3: { voltage: 910, offset: 803 },
  },
};

const systemctl = `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const [action, unit] = process.argv.slice(2);
if (action === "stop" && process.env.FIXTURE_REQUIRED_MARKER && !existsSync(process.env.FIXTURE_REQUIRED_MARKER)) {
  appendFileSync(process.env.FIXTURE_TRACE, "missing manual-reset marker at stop\\n");
  process.exit(65);
}
appendFileSync(process.env.FIXTURE_TRACE, \`systemctl \${action} \${unit}\\n\`);
const mode = process.env.FIXTURE_SERVICE_MODE;
if (action === "is-active" && unit === "lactd.service") {
  process.stdout.write(\`  \${mode} \\n\`);
  process.exitCode = mode === "active" ? 0 : 3;
} else if (action === "stop" || action === "restart") {
  process.exitCode = mode === "restart-fails" && action === "restart" && unit === "lactd.service" ? 1 : 0;
} else {
  process.exitCode = 64;
}
`;

const run = (args, env = {}) => new Promise((resolve) => {
  execFile(tool, args, { env: { ...process.env, ...env }, timeout: 20_000 }, (error, stdout, stderr) => {
    resolve({ status: error ? error.code : 0, stdout, stderr, said: stdout + stderr.replace(/^gpu-undervolt: /gmu, "") });
  });
});

async function invoke(t, command, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gpu-undervolt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [runDir, trace] = [join(dir, "run"), join(dir, "trace")];
  const [lock, marker] = [join(runDir, "lock"), join(runDir, "manual-reset")];
  mkdirSync(runDir);
  if (options.lock !== undefined) writeFileSync(lock, options.lock);
  if (options.marker) writeFileSync(marker, "");
  writeFileSync(join(dir, "expected.json"), options.text ?? JSON.stringify({ ...EXPECTED, ...options.expected }));
  writeFileSync(join(dir, "systemctl.mjs"), systemctl, { mode: 0o700 });
  const result = await run([
    "--nvml", driver, "--nvapi", driver, "--systemctl", join(dir, "systemctl.mjs"), "--run-dir", runDir,
    "--expected", join(dir, "expected.json"), command,
  ], {
    FIXTURE_TRACE: trace,
    FIXTURE_DRIVER_MODE: options.driver ?? "",
    FIXTURE_SERVICE_MODE: options.service ?? "inactive",
    FIXTURE_REQUIRED_MARKER: options.requireMarkerOnStop ? marker : "",
  });
  return {
    ...result,
    trace: existsSync(trace) ? readFileSync(trace, "utf8").trimEnd().split("\n") : [],
    lock: existsSync(lock) ? readFileSync(lock, "utf8") : null,
    marker: existsSync(marker),
  };
}

const services = ({ trace }) => trace.filter((line) => line.startsWith("systemctl"));
const stopped = ["systemctl stop lactd.service", "systemctl is-active lactd.service"];

function assertOrder(trace, calls) {
  let position = -1;
  for (const call of calls) {
    const next = trace.indexOf(call, position + 1);
    assert.ok(next > position, `expected ${call} after position ${position}`);
    position = next;
  }
}

describe("against a fake driver and systemctl", { concurrency: 8 }, () => {
  test("show prints the card and factory its stock curve", async (t) => {
    const show = await invoke(t, "show", { lock: "[180, 2895]" });
    assert.deepEqual([show.status, show.stderr], [0, ""]);
    assert.equal(show.stdout, [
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
    ].join("\n"));
    const factory = await invoke(t, "factory");
    assert.deepEqual([factory.status, factory.stdout, factory.stderr], [0, "880:1700 890:1830 900:2002 910:2092\n", ""]);
  });

  test("lock records the lock, and forgets it when the driver refuses", async (t) => {
    const locked = await invoke(t, "lock");
    assert.deepEqual([locked.status, locked.lock], [0, "[180, 2895]"]);
    const refused = await invoke(t, "lock", { driver: "lock", lock: "[1, 2]" });
    assert.deepEqual([refused.status, refused.lock], [1, null]);
    assert.equal(refused.said, "could not lock the core clock to [180, 2895] MHz: nvmlDeviceSetGpuLockedClocks failed with NVML status 999\n");
  });

  test("verify accepts the undervolt without touching lactd", async (t) => {
    const verified = await invoke(t, "verify", { lock: "[180, 2895]" });
    assert.deepEqual([verified.status, verified.stderr], [0, ""]);
    assert.equal(verified.stdout, "undervolt applied: lock [180, 2895] MHz, 900 mV point 2895 MHz (+893), memory P0 +500, power limit 574 W\n");
    assert.deepEqual(services(verified), []);
  });

  test("verify reads decimal index aliases as their canonical keys", async (t) => {
    const verified = await invoke(t, "verify", {
      lock: "[180, 2895]",
      expected: { core_offsets: { " +01 ": -15 }, curve: { " +02 ": { voltage: 900, offset: 893 } } },
    });
    assert.equal(verified.status, 0);
    assert.match(verified.stdout, /^undervolt applied:/u);
    assert.deepEqual(services(verified), []);
  });

  test("verify retries a read that fails while it writes the summary", async (t) => {
    const verified = await invoke(t, "verify", { lock: "[180, 2895]", driver: "summary-power-once" });
    assert.equal(verified.status, 0);
    assert.match(verified.stdout, /^undervolt applied:/u);
    assert.deepEqual(services(verified), []);
  });

  test("reset holds the card at stock and unlocks it last", async (t) => {
    const reset = await invoke(t, "reset");
    assert.deepEqual([reset.status, reset.stdout, reset.stderr], [0, stock, ""]);
    assert.deepEqual([reset.marker, reset.lock], [true, null]);
    assert.deepEqual(services(reset), ["systemctl stop gpu-undervolt-verify.service", ...stopped]);
    const unlock = reset.trace.indexOf("nvmlDeviceResetGpuLockedClocks");
    assert.ok(reset.trace.indexOf("nvmlDeviceSetPowerManagementLimit") < unlock);
    assert.ok(reset.trace.lastIndexOf("curve_control") < unlock);
    assert.ok(reset.trace.lastIndexOf("nvmlDeviceGetClockOffsets") > unlock);
  });

  test("suspend leaves the card alone while lactd runs", async (t) => {
    const blocked = await invoke(t, "suspend", { service: "active" });
    assert.equal(blocked.status, 1);
    assert.match(blocked.said, /lactd is active\nnot sleeping: the GPU isn't confirmed stock\n$/u);
    assert.equal(blocked.marker, false);
    assert.ok(!blocked.trace.includes("nvmlDeviceSetGpuLockedClocks"));
  });

  for (const [mode, reason] of [
    ["curve", /reset: curve: NvAPI call 0x733e009 failed with status 999/u],
    ["missing-set-control", /reset: curve: NvAPI call 0x733e009 is unavailable/u],
    ["residual-khz", /curve point 2 offset reads \+999 kHz/u],
  ]) {
    test(`suspend keeps the clock lock when the curve isn't stock: ${mode}`, async (t) => {
      const failed = await invoke(t, "suspend", { driver: mode, service: "failed" });
      assert.equal(failed.status, 1);
      assert.match(failed.said, reason);
      assert.match(failed.said, /kept the core clock lock, which is in place/u);
      assert.match(failed.said, /the reset didn't complete/u);
      assert.equal(failed.lock, "[180, 2895]");
      assert.ok(!failed.trace.includes("nvmlDeviceResetGpuLockedClocks"));
      assertOrder(failed.trace, [
        "query 0x733e009", "nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit", "curve_control",
      ]);
    });
  }

  test("suspend fails on a power limit that didn't reset, but still unlocks", async (t) => {
    const failed = await invoke(t, "suspend", { driver: "power-stuck" });
    assert.equal(failed.status, 1);
    assert.match(failed.said, /power limit: reads 574500 mW, expected stock 575000 mW/u);
    assert.match(failed.said, /the reset didn't complete/u);
    assertOrder(failed.trace, [
      "nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit", "nvmlDeviceResetGpuLockedClocks",
    ]);
    assert.equal(failed.lock, null);
  });

  test("reapply restarts both services without opening the driver", async (t) => {
    const retry = await invoke(t, "reapply", { marker: true, service: "restart-fails", driver: "init" });
    assert.equal(retry.status, 1);
    assert.match(retry.said, /lactd or gpu-undervolt-verify failed/u);
    assert.deepEqual(retry.trace, ["systemctl restart lactd.service", "systemctl restart gpu-undervolt-verify.service"]);
    assert.deepEqual([retry.lock, retry.marker], [null, false]);
  });

  const cap = { voltage: 900, offset: 893 };
  for (const [field, value, issue] of [
    ["power_limit_mw", "574500", "power_limit_mw:"],
    ["cap_voltage", 901, "cap_voltage:"],
    ["core_offsets", { "0x1": -15 }, "0x1: expected a decimal index"],
    ["core_offsets", { "+1": -15, 1: 20 }, "duplicate decimal index 1"],
    ["core_offsets", { "+1": -15, 1: -15 }, "duplicate decimal index 1"],
    ["core_offsets", { ["__proto__"]: 15, 1: -15 }, "__proto__: expected a decimal index"],
    ["core_offsets", { constructor: 15, 1: -15 }, "constructor: expected a decimal index"],
    ["curve", { "+2": { ...cap, offset: 10 }, 2: cap }, "duplicate decimal index 2"],
    ["curve", { ["__proto__"]: cap, 2: cap }, "__proto__: expected a decimal index"],
  ]) {
    test(`verify resets to stock on an invalid ${field} ${JSON.stringify(value)}`, async (t) => {
      const failed = await invoke(t, "verify", { lock: "[180, 2895]", expected: { [field]: value } });
      assert.equal(failed.status, 1);
      assert.ok(failed.stdout.startsWith(`invalid expected configuration: ${field}`), failed.stdout);
      assert.ok(failed.stdout.includes(issue), failed.stdout);
      assert.ok(failed.stdout.endsWith(stock));
      assert.deepEqual([failed.lock, failed.marker], [null, false]);
      assert.deepEqual(services(failed), stopped);
      assertOrder(failed.trace, [
        "systemctl is-active lactd.service", "nvmlDeviceSetGpuLockedClocks", "nvmlDeviceSetClockOffsets",
        "set_curve_control", "nvmlDeviceSetPowerManagementLimit", "nvmlDeviceGetPowerManagementLimit",
        "curve_control", "nvmlDeviceResetGpuLockedClocks",
      ]);
    });
  }

  test("reset holds the marker and stops both units before refusing missing lock bounds", async (t) => {
    const refused = await invoke(t, "reset", {
      lock: "[180, 2895]", expected: { locked_clocks: undefined }, requireMarkerOnStop: true,
    });
    assert.equal(refused.status, 1);
    assert.match(refused.said, /^not resetting the GPU without valid lock bounds: locked_clocks:/u);
    assert.deepEqual([refused.lock, refused.marker], ["[180, 2895]", true]);
    assert.deepEqual(refused.trace.slice(6), ["systemctl stop gpu-undervolt-verify.service", ...stopped]);
  });

  for (const [service, reason] of [
    ["active", "lactd is active"], ["inactive", "not resetting the GPU without valid lock bounds"],
  ]) {
    test(`suspend checks lactd stopped before it reads the lock bounds: ${service}`, async (t) => {
      const refused = await invoke(t, "suspend", { service, expected: { locked_clocks: undefined } });
      assert.equal(refused.status, 1);
      assert.ok(refused.said.includes(reason));
      assert.ok(refused.said.endsWith("not sleeping: the GPU isn't confirmed stock\n"));
      assert.deepEqual([refused.lock, refused.marker], [null, false]);
      assert.deepEqual(refused.trace.slice(6), stopped);
    });
  }

  test("a driver that fails to start, or has no card, is an error", async (t) => {
    for (const [mode, reason] of [
      ["init", "nvmlInit failed with NVML status 999"], ["no-gpu", "NvAPI found no NVIDIA GPU"],
    ]) {
      const failed = await invoke(t, "show", { driver: mode });
      assert.equal(failed.status, 1);
      assert.ok(failed.stderr.includes(reason), failed.stderr);
    }
  });

  test("refuses to start without a readable configuration", async (t) => {
    const broken = await invoke(t, "reset", { text: "{" });
    assert.deepEqual([broken.status, broken.trace, broken.marker], [1, [], false]);
  });
});

test("argument errors and help don't open the driver", async () => {
  const missing = await run(["show"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--expected/u);
  const help = await run(["suspend", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: gpu-undervolt/imu);
});
