import { mkdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isRecord } from "./stream.ts";

export interface PaceOptions {
  readonly dir: string;
  readonly gapMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

const staleLockMs = 60_000;
const lockPollMs = 250;

function code(error: unknown): unknown {
  return isRecord(error) ? error["code"] : undefined;
}

async function acquire(lock: string, options: PaceOptions): Promise<void> {
  for (;;) {
    options.signal.throwIfAborted();
    try {
      await mkdir(lock);
      return;
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
    }
    try {
      const { mtimeMs } = await stat(lock);
      if (options.now() - mtimeMs > staleLockMs) {
        await rmdir(lock).catch(() => undefined);
        continue;
      }
    } catch (error) {
      if (code(error) === "ENOENT") continue;
      throw error;
    }
    await options.sleep(lockPollMs, options.signal);
  }
}

export async function paced<T>(options: PaceOptions, action: () => Promise<T>): Promise<T> {
  options.signal.throwIfAborted();
  await mkdir(options.dir, { recursive: true, mode: 0o700 });
  const lock = join(options.dir, "lock");
  const stamp = join(options.dir, "last-request");
  await acquire(lock, options);
  try {
    let last = 0;
    try {
      last = Number((await readFile(stamp, "utf8")).trim()) || 0;
    } catch (error) {
      if (code(error) !== "ENOENT") throw error;
    }
    const wait = last + options.gapMs - options.now();
    if (wait > 0) await options.sleep(Math.min(wait, options.gapMs), options.signal);
    options.signal.throwIfAborted();
    const temporary = `${stamp}.${process.pid}`;
    await writeFile(temporary, `${options.now()}\n`);
    await rename(temporary, stamp);
  } finally {
    await rmdir(lock).catch(() => undefined);
  }
  options.signal.throwIfAborted();
  return action();
}
