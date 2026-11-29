import { readFileSync } from "node:fs";
import { argumentsFor } from "./arguments.ts";
import type { Device } from "./device.ts";
import { readExpectedConfig, readLockConfig } from "./expected.ts";
import { Lact, State, systemctl } from "./runtime.ts";
import { factory, lock, manualReset, reapply, show, suspend, verify } from "./undervolt.ts";
import type { Log, Timing } from "./undervolt.ts";

interface Cli {
  readonly defaultExpected: string | undefined;
  readonly openDevice: () => Device;
  readonly stdout: Log;
  readonly stderr: Log;
  readonly timing?: Timing;
}

export function runCli(argv: readonly string[], cli: Cli): number {
  const args = argumentsFor(argv, cli.defaultExpected);
  if (args.kind === "invalid") {
    cli.stderr(args.text);
    return 2;
  }
  const log = cli.stdout;
  if (args.kind === "help") {
    log(args.text);
    return 0;
  }
  const configured: unknown = JSON.parse(readFileSync(args.expected, "utf8"));
  const state = new State(args.runDir);
  const lact = new Lact(systemctl(args.systemctl));
  const runtime = { lact, state, log };
  if (args.command === "reapply") return reapply(runtime);
  const gpu = cli.openDevice();
  const recovery = { ...runtime, gpu, readLock: () => readLockConfig(configured) };
  switch (args.command) {
    case "show":
      show(gpu, state, log);
      return 0;
    case "factory":
      factory(gpu, log);
      return 0;
    case "lock": {
      const bounds = recovery.readLock();
      if (bounds.kind === "invalid") {
        log(`invalid expected configuration: ${bounds.issue}`);
        return 1;
      }
      return lock(recovery, bounds.config.locked_clocks) === "locked" ? 0 : 1;
    }
    case "verify":
      return verify(recovery, () => readExpectedConfig(configured), cli.timing);
    case "suspend":
      return suspend(recovery);
    case "reset":
      return manualReset(recovery);
  }
}
