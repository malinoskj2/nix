import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The launcher mounts this from the host. Orca's Open game stream reads the port and key here
// and takes the address from the launcher, so the file can only point at this sandbox's preview.
export function displayDir(): string {
  return process.env.SANDBOX_DISPLAY_DIR || "/run/agent-display";
}

export function publishStream(dir: string, port: number, token: string): void {
  if (!existsSync(dir)) return;
  const file = join(dir, "game-stream.json");
  const temp = `${file}.${process.pid}`;
  try {
    writeFileSync(temp, JSON.stringify({ port, token }) + "\n", { mode: 0o600 });
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    console.error(`game-stream: Orca's Open game stream won't find this stream: ${(err as Error).message}`);
  }
}

export function unpublishStream(dir: string): void {
  rmSync(join(dir, "game-stream.json"), { force: true });
}
