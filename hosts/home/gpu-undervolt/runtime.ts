import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import type { ClockBounds } from "./device.ts";

const SYSTEMCTL_TIMEOUT = 45;
const VERIFY_TIMEOUT = 240;
const LACTD = "lactd.service";
const VERIFIER = "gpu-undervolt-verify.service";

type Action = "restart" | "stop" | "is-active";
type Unit = typeof LACTD | typeof VERIFIER;
export type RunSystemctl = (args: readonly [Action, Unit], timeout: number) => {
  status: number | null;
  stdout: string;
};

export function systemctl(executable: string): RunSystemctl {
  return (args, timeout) => {
    const result = spawnSync(executable, args, {
      encoding: "utf8",
      timeout: timeout * 1000,
      killSignal: "SIGKILL",
      maxBuffer: Infinity,
    });
    if (result.error) {
      if ("code" in result.error && result.error.code === "ETIMEDOUT") return { status: null, stdout: "" };
      throw result.error;
    }
    const status = result.signal === null ? result.status : -constants.signals[result.signal];
    return { status, stdout: result.stdout.trim() };
  };
}

export class LactdStillRunning extends Error {}

export class Lact {
  private readonly run: RunSystemctl;

  constructor(run: RunSystemctl) {
    this.run = run;
  }

  restart(): boolean {
    return this.run(["restart", LACTD], SYSTEMCTL_TIMEOUT).status === 0;
  }

  stop(): void {
    const { status } = this.run(["stop", LACTD], SYSTEMCTL_TIMEOUT);
    const { stdout: state } = this.run(["is-active", LACTD], SYSTEMCTL_TIMEOUT);
    if (state !== "inactive" && state !== "failed") {
      throw new LactdStillRunning(`systemctl stop lactd returned ${status ?? "None"}, and lactd is ${state || "unknown"}`);
    }
  }

  stopVerifier(): void {
    this.run(["stop", VERIFIER], SYSTEMCTL_TIMEOUT);
  }

  restartVerifier(): boolean {
    return this.run(["restart", VERIFIER], VERIFY_TIMEOUT).status === 0;
  }
}

export const RUN_DIR = "/run/gpu-undervolt";

export function formatLock(bounds: unknown): string {
  if (bounds === null) return "None";
  if (Array.isArray(bounds)) {
    const elements: readonly unknown[] = bounds;
    return `[${elements.map((value) => formatLock(value)).join(", ")}]`;
  }
  return typeof bounds === "string" ? bounds : JSON.stringify(bounds);
}

export class State {
  readonly marker: string;
  private readonly directory: string;
  private readonly lockRecord: string;

  constructor(directory = RUN_DIR) {
    this.directory = directory;
    this.marker = join(directory, "manual-reset");
    this.lockRecord = join(directory, "lock");
  }

  manualReset(): boolean {
    return existsSync(this.marker);
  }

  holdManualReset(): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.marker, "");
  }

  clearManualReset(): void {
    if (this.manualReset()) unlinkSync(this.marker);
  }

  lockedClocks(): unknown {
    try {
      const bounds: unknown = JSON.parse(readFileSync(this.lockRecord, "utf8"));
      return bounds;
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof Error && "code" in error)) return null;
      throw error;
    }
  }

  recordLock(bounds: ClockBounds): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.lockRecord, formatLock(bounds));
  }

  forgetLock(): void {
    if (existsSync(this.lockRecord)) unlinkSync(this.lockRecord);
  }
}
