import { stat } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

export async function waitForFile(path: string): Promise<void> {
  const signal = AbortSignal.timeout(10_000);
  for (;;) {
    try {
      await stat(path);
      return;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    await setTimeout(10, undefined, { signal });
  }
}
