import { chmod, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Server, Socket } from "node:net";
import { isObject } from "./protocol.ts";

const require = createRequire(import.meta.url);

export function peerPid(socket: Socket): number | null {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } })._handle;
  const binding = require("./unix-socket.node") as { peerPid?: (fd: number) => unknown };
  if (typeof handle?.fd !== "number" || typeof binding.peerPid !== "function") return null;
  const pid = binding.peerPid(handle.fd);
  return typeof pid === "number" ? pid : null;
}

export async function listen(server: Server, path: string): Promise<void> {
  if (Buffer.byteLength(path) > 107 || path.includes("\0")) throw new Error(`invalid broker socket path: ${path}`);
  try {
    await unlink(path);
  } catch (error) {
    if (!isObject(error) || error["code"] !== "ENOENT") throw error;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const mask = process.umask(0o117);
    try {
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(mask);
    }
  });
  await chmod(path, 0o660);
}
