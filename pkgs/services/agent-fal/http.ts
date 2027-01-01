import type { IncomingHttpHeaders } from "node:http";
import { request } from "node:https";
import { Readable } from "node:stream";
import type { Http } from "./fal.ts";

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

function headers(incoming: IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) result.append(name, item);
  }
  return result;
}

function body(value: RequestInit["body"]): string | Uint8Array | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" || value instanceof Uint8Array) return value;
  throw new TypeError("the fal broker sends only string or byte bodies");
}

// Node's fetch parses HTTP with WebAssembly, which the broker's --jitless leaves out.
export const nodeHttp: Http = (url, init) => new Promise((resolve, reject) => {
  const target = new URL(url);
  if (target.protocol !== "https:") {
    reject(new TypeError(`the fal broker only speaks https, not ${target.protocol}`));
    return;
  }
  const payload = body(init.body);
  const outgoing = new Headers(init.headers);
  if (payload !== undefined) outgoing.set("content-length", String(Buffer.byteLength(payload)));
  const req = request(target, {
    method: init.method ?? "GET",
    headers: Object.fromEntries(outgoing),
    signal: init.signal ?? undefined,
  }, (res) => {
    const status = res.statusCode ?? 0;
    if (init.redirect === "error" && status >= 300 && status < 400) {
      res.destroy();
      reject(new TypeError(`${target.origin} answered with a ${status} redirect`));
      return;
    }
    const nullBody = NULL_BODY.has(status) || init.method === "HEAD";
    if (nullBody) res.resume();
    try {
      resolve(new Response(nullBody ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: headers(res.headers) }));
    } catch (error) {
      res.destroy();
      reject(error);
    }
  });
  req.on("error", reject);
  req.end(payload);
});
