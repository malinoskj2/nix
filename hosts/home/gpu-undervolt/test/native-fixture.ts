import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EXPECTED_JSON } from "./system.ts";

export function fixtureLibrary(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "gpu-undervolt-driver-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const library = join(dir, "fake-driver.so");
  const source = fileURLToPath(new URL("fake-driver.c", import.meta.url));
  const { status, stderr, error } = spawnSync("cc", [
    "-std=c11", "-Wall", "-Wextra", "-Werror", "-shared", "-fPIC", source, "-o", library,
  ], { encoding: "utf8", timeout: 15_000 });
  if (error) throw error;
  assert.equal(status, 0, stderr);
  return library;
}

interface FixtureOptions {
  readonly driverMode?: string;
  readonly serviceMode?: "active" | "failed" | "inactive" | "restart-fails";
  readonly lock?: string;
  readonly marker?: boolean;
  readonly invalidConfig?: boolean;
  readonly expectedOverrides?: Readonly<Record<string, unknown>>;
  readonly requireMarkerOnStop?: boolean;
}

export function createFixture(dir: string, options: FixtureOptions = {}): {
  argv: string[];
  env: NodeJS.ProcessEnv;
  snapshot: () => { trace: string[]; lock: string | null; marker: boolean };
} {
  const runDir = join(dir, "run");
  mkdirSync(runDir, { recursive: true });
  const trace = join(dir, "trace");
  const lock = join(runDir, "lock");
  const marker = join(runDir, "manual-reset");
  const systemctl = join(dir, "systemctl.mjs");
  const expected = join(dir, "expected.json");
  rmSync(trace, { force: true });
  rmSync(lock, { force: true });
  rmSync(marker, { force: true });
  if (options.lock !== undefined) writeFileSync(lock, options.lock);
  if (options.marker === true) writeFileSync(marker, "");
  writeFileSync(expected, options.invalidConfig === true ? "{" : JSON.stringify({
    ...EXPECTED_JSON,
    power_limit_mw: 574500,
    core_offsets: { 1: -15 },
    curve: { ...EXPECTED_JSON.curve, 0: { voltage: 880, offset: -391 } },
    ...options.expectedOverrides,
  }));
  writeFileSync(systemctl, `#!${process.execPath}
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
`, { mode: 0o700 });
  return {
    argv: ["--systemctl", systemctl, "--run-dir", runDir, "--expected", expected],
    env: {
      ...process.env,
      FIXTURE_TRACE: trace,
      FIXTURE_DRIVER_MODE: options.driverMode ?? "",
      FIXTURE_SERVICE_MODE: options.serviceMode ?? "inactive",
      FIXTURE_REQUIRED_MARKER: options.requireMarkerOnStop === true ? marker : "",
    },
    snapshot: () => ({
      trace: existsSync(trace) ? readFileSync(trace, "utf8").trimEnd().split("\n") : [],
      lock: existsSync(lock) ? readFileSync(lock, "utf8") : null,
      marker: existsSync(marker),
    }),
  };
}

export function invokeFixture(library: string, command: string, fixture: ReturnType<typeof createFixture>): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const runner = fileURLToPath(new URL("fixture-cli.ts", import.meta.url));
  const result = spawnSync(process.execPath, [runner, library, ...fixture.argv, command], {
    encoding: "utf8", env: fixture.env, timeout: 15_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
