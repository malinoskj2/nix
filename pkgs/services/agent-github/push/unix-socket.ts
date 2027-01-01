import { createRequire } from "node:module";
import { Socket } from "node:net";

const require = createRequire(import.meta.url);

function descriptor(socket: Socket): number {
  // The pinned Node runtime does not expose a connected socket's descriptor publicly.
  if ("_handle" in socket && typeof socket._handle === "object" && socket._handle !== null
      && "fd" in socket._handle && typeof socket._handle.fd === "number") return socket._handle.fd;
  return -1;
}

function socketFunction(value: unknown): value is (fd: number) => unknown {
  return typeof value === "function";
}

function duplicate(socket: Socket): number {
  const binding: unknown = require("./unix-socket.node");
  if (typeof binding !== "object" || binding === null) throw new TypeError("invalid Unix socket binding");
  const operation: unknown = Object.getOwnPropertyDescriptor(binding, "duplicate")?.value;
  if (!socketFunction(operation)) throw new TypeError("Unix socket binding is missing duplicate");

  const result = operation(descriptor(socket));
  return typeof result === "number" ? result : -1;
}

export function socketWriter(socket: Socket): Socket {
  const fd = duplicate(socket);
  if (fd < 0) throw new Error("could not open the push socket for writing");

  // Node destroys a socket on a failed write. Keep the reader's descriptor alive for the reply.
  const writer = new Socket({ fd, readable: false, writable: true });
  writer.on("error", () => { /* Write callbacks report these errors to the uploader. */ });
  return writer;
}
