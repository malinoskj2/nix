import { createRequire } from "node:module";
import { Socket } from "node:net";

const require = createRequire(import.meta.url);

function descriptor(socket: Socket): number {
  // The pinned Node runtime does not expose an accepted or connected socket's descriptor publicly.
  if ("_handle" in socket && typeof socket._handle === "object" && socket._handle !== null
      && "fd" in socket._handle && typeof socket._handle.fd === "number") return socket._handle.fd;
  return -1;
}

function socketFunction(value: unknown): value is (fd: number) => unknown {
  return typeof value === "function";
}

function nativeCall(name: "peerPid" | "duplicate", socket: Socket): number | null {
  const binding: unknown = require("./unix-socket.node");
  if (typeof binding !== "object" || binding === null) throw new TypeError("invalid Unix socket binding");
  const operation: unknown = Object.getOwnPropertyDescriptor(binding, name)?.value;
  if (!socketFunction(operation)) throw new TypeError(`Unix socket binding is missing ${name}`);

  const result = operation(descriptor(socket));
  return typeof result === "number" ? result : null;
}

export function peerPid(socket: Socket): number | null {
  return nativeCall("peerPid", socket);
}

export function socketWriter(socket: Socket): Socket {
  const fd = nativeCall("duplicate", socket);
  if (fd === null || fd < 0) throw new Error("could not open the push gateway socket for writing");

  // Node destroys a socket on a failed write. Keep the reader's descriptor alive for the reply.
  const writer = new Socket({ fd, readable: false, writable: true });
  writer.on("error", () => { /* Write callbacks report these errors to the uploader. */ });
  return writer;
}
