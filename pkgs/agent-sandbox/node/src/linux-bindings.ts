import { createRequire } from "node:module";
import type { Socket } from "node:net";

function isDescriptorFunction(value: unknown): value is (fd: number) => unknown {
  return typeof value === "function";
}

const binding: unknown = createRequire(import.meta.url)("./linux-bindings.node");
if (
  typeof binding !== "object" ||
  binding === null ||
  !("peerPid" in binding) ||
  !isDescriptorFunction(binding.peerPid) ||
  !("tryLock" in binding) ||
  !isDescriptorFunction(binding.tryLock)
) {
  throw new Error("Sandbox Linux bindings are unavailable");
}

const getPeerPid = binding.peerPid;
const acquireLock = binding.tryLock;

export function tryLock(fd: number): boolean {
  const locked: unknown = acquireLock(fd);
  if (typeof locked !== "boolean") throw new TypeError("Invalid Linux file lock result");
  return locked;
}

export function peerPid(socket: Socket): number {
  // Node does not expose SO_PEERCRED or the accepted socket descriptor publicly.
  if (
    !("_handle" in socket) ||
    typeof socket._handle !== "object" ||
    socket._handle === null ||
    !("fd" in socket._handle) ||
    typeof socket._handle.fd !== "number" ||
    socket._handle.fd < 0
  ) {
    throw new Error("Unix socket descriptor is unavailable");
  }
  const pid: unknown = getPeerPid(socket._handle.fd);
  if (typeof pid !== "number") throw new TypeError("Invalid Unix socket peer PID");
  return pid;
}
