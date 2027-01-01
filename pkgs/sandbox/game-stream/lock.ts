import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { alive, processRef, type ProcessRef } from "./processes.ts";

export class LockHeld extends Error {
  readonly holder: ProcessRef;
  constructor(holder: ProcessRef) {
    super(`another game-stream start is running (pid ${holder.pid})`);
    this.holder = holder;
  }
}

function readHolder(file: string): ProcessRef | null {
  try {
    const ref = JSON.parse(readFileSync(file, "utf8")) as ProcessRef;
    return Number.isInteger(ref.pid) && typeof ref.start === "string" ? ref : null;
  } catch {
    return null;
  }
}

function code(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

// The lock file appears by link(2) with its content already written, so a reader never sees it empty.
// A lock whose holder is gone is moved aside under a private name before it is removed; if what was
// moved turns out to be a live holder's fresh lock, it is put back and this start gives up.
export function acquireLock(file: string, self: ProcessRef | null = processRef(process.pid)): () => void {
  if (!self) throw new Error("cannot read this process's start time");
  const body = JSON.stringify(self) + "\n";
  const tmp = `${file}.${self.pid}.${self.start}`;
  writeFileSync(tmp, body, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        linkSync(tmp, file);
        return () => {
          try {
            if (readFileSync(file, "utf8") === body) rmSync(file, { force: true });
          } catch {
            // Already gone.
          }
        };
      } catch (err) {
        if (code(err) !== "EEXIST") throw err;
      }
      const holder = readHolder(file);
      if (holder && alive(holder)) throw new LockHeld(holder);
      const aside = `${file}.stale.${self.pid}.${self.start}`;
      try {
        renameSync(file, aside);
      } catch (err) {
        if (code(err) === "ENOENT") continue;
        throw err;
      }
      const moved = readHolder(aside);
      if (moved && alive(moved)) {
        try {
          linkSync(aside, file);
        } catch {
          // A newer start holds the lock now; either way this one stops.
        }
        rmSync(aside, { force: true });
        throw new LockHeld(moved);
      }
      rmSync(aside, { force: true });
    }
    throw new Error(`could not take ${file}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}
