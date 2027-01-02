import { chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { headerEnd, maxHead, rewriteRequest, transcriptRoots } from "./hook-request.js";
import { errorMessage, hasText } from "./json-object.js";
import { peerPid } from "./linux-bindings.js";

const idleTimeout = 5000;
const maxConnections = 32;

async function currentEndpoint(file: string, fallback: number): Promise<{ port: number; token?: string }> {
  let port = fallback;
  let token: string | undefined;
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch {
    return { port }; // The desktop can restart or remove its endpoint file.
  }
  if (bytes.some((byte) => byte > 127)) return { port };
  const input = bytes.toString("ascii");
  for (const line of input.split(/\r?\n/)) {
    const portValue = /^ORCA_AGENT_HOOK_PORT=(\d{1,5})$/.exec(line)?.[1];
    const candidate = Number(portValue);
    if (candidate > 0 && candidate <= 65535) port = candidate;
    const tokenValue = /^ORCA_AGENT_HOOK_TOKEN=([\w.~+/=-]+)$/.exec(line)?.[1];
    if (tokenValue !== undefined) token = tokenValue;
  }
  return token === undefined ? { port } : { port, token };
}

interface ProxyOptions {
  endpoint: string;
  fallback: number;
  roots: ReturnType<typeof transcriptRoots>;
}

async function connect(client: Socket, options: ProxyOptions): Promise<void> {
  let upstream: Socket | undefined;
  client.setTimeout(idleTimeout, () => {
    client.destroy();
  });
  client.on("error", () => {
    upstream?.destroy();
  });
  client.on("close", () => {
    upstream?.destroy();
  });
  const iterator = client.iterator({ destroyOnReturn: false });
  async function read(): Promise<Buffer | undefined> {
    const next: IteratorResult<unknown> = await iterator.next();
    if (next.done) return undefined;
    if (!Buffer.isBuffer(next.value)) throw new TypeError("Expected a binary socket chunk");
    return next.value;
  }
  try {
    let data = Buffer.alloc(0);
    let split = -1;
    while (split === -1 && data.length <= maxHead) {
      const chunk = await read();
      if (chunk === undefined) return;
      data = Buffer.concat([data, chunk]);
      split = data.indexOf(headerEnd);
    }
    if (split === -1 || split > maxHead) return;
    const { port, token } = await currentEndpoint(options.endpoint, options.fallback);
    const request = await rewriteRequest({
      head: data.subarray(0, split),
      initialBody: data.subarray(split + headerEnd.length),
      roots: options.roots,
      peer: peerPid(client),
      token,
      read,
      sendContinue: () => {
        client.write("HTTP/1.1 100 Continue\r\n\r\n");
      },
    });
    await iterator.return?.();
    if (client.destroyed) return;

    const target = createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
    upstream = target;
    target.setTimeout(2000, () => {
      target.destroy();
      client.destroy();
    });
    target.on("error", () => {
      client.destroy();
    });
    target.on("connect", () => {
      target.setTimeout(idleTimeout);
    });
    target.write(request);
    target.pipe(client);
    client.pipe(target);
  } finally {
    if (upstream === undefined) client.destroy();
  }
}

export function startProxy(path: string, options: ProxyOptions): Server {
  const server = createServer({ allowHalfOpen: true }, (client) => {
    void connect(client, options).catch(() => {
      client.destroy();
    });
  });
  server.maxConnections = maxConnections;
  // Restrict the socket at bind time, before it becomes connectable.
  const previous = process.umask(0o177);
  try {
    server.listen({ path, backlog: maxConnections }, () => chmodSync(path, 0o600));
  } finally {
    process.umask(previous);
  }
  return server;
}

const [socket, endpoint, port, codexContainer, codexHost, geminiContainer, geminiHost, grokHost, ...extra] =
  process.argv.slice(2);
if (
  socket === undefined ||
  endpoint === undefined ||
  !hasText(port) ||
  !hasText(codexContainer) ||
  !hasText(codexHost) ||
  !hasText(geminiContainer) ||
  !hasText(geminiHost) ||
  !hasText(grokHost) ||
  extra.length > 0 ||
  !/^\d+$/.test(port) ||
  Number(port) > 65535
) {
  process.stderr.write(
    "usage: hook-proxy <socket> <endpoint-file> <fallback-port> <container-codex-home> <host-codex-home> <container-gemini-home> <host-gemini-home> <host-grok-home>\n",
  );
  process.exitCode = 1;
} else {
  const roots = transcriptRoots({ codexContainer, codexHost, geminiContainer, geminiHost, grokHost });
  const server = startProxy(socket, { endpoint, fallback: Number(port), roots });
  server.on("error", (error) => {
    process.stderr.write(`hook-proxy: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
