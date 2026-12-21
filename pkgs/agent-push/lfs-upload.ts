import { createReadStream } from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { httpAgent, httpsAgent } from "./github.ts";
import type { LfsObject } from "./lfs.ts";
import { jsonObject, Refused, TimedOut } from "./protocol.ts";

const BATCH = 100;
const MAX_REPLY = 2 * 1024 * 1024;
const API_TIMEOUT = 60_000;
const UPLOAD_TIMEOUT = 3_600_000;
const LFS_JSON = "application/vnd.git-lfs+json";
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;

interface Action {
  readonly href: URL;
  readonly header: Record<string, string>;
}

interface Planned {
  readonly object: LfsObject;
  readonly upload: Action;
  readonly verify: Action | undefined;
  readonly authenticated: boolean;
}

async function exchange(
  url: URL,
  method: string,
  headers: OutgoingHttpHeaders,
  body: Buffer | { readonly file: string },
  timeout: number,
): Promise<{ status: number; text: string }> {
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const options = { method, headers, signal };
      const request = url.protocol === "https:"
        ? httpsRequest(url, { ...options, agent: httpsAgent }, resolve)
        : httpRequest(url, { ...options, agent: httpAgent }, resolve);
      request.once("error", reject);
      if (Buffer.isBuffer(body)) request.end(body);
      else pipeline(createReadStream(body.file), request).catch(reject);
    });
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > MAX_REPLY) throw new Refused("the LFS server's reply is too large");
      chunks.push(chunk);
    }
    return { status: response.statusCode ?? 0, text: Buffer.concat(chunks, length).toString("utf8") };
  } catch (error) {
    if (error instanceof Refused) throw error;
    if (signal.aborted) throw new TimedOut("the LFS request timed out", { cause: error });
    throw new Refused("the LFS server is unreachable", { cause: error });
  }
}

// Actions come from GitHub's authenticated batch reply; they still may not downgrade to plain
// HTTP or carry credentials in the URL.
function action(value: unknown, endpoint: URL): Action {
  if (typeof value !== "object" || value === null) throw new Refused("the LFS server returned an invalid action");
  const { href, header } = value as Record<string, unknown>;
  let url: URL;
  try {
    url = new URL(String(href));
  } catch (error) {
    throw new Refused("the LFS server returned an invalid action URL", { cause: error });
  }
  if ((url.protocol !== "https:" && url.origin !== endpoint.origin) || url.username !== "" || url.password !== "") {
    throw new Refused("the LFS server returned an action URL that isn't HTTPS");
  }
  const headers: Record<string, string> = {};
  if (header !== undefined) {
    if (typeof header !== "object" || header === null || Array.isArray(header)) throw new Refused("the LFS server returned invalid action headers");
    for (const [name, entry] of Object.entries(header)) {
      if (!HEADER_NAME.test(name) || typeof entry !== "string" || /[\r\n\0]/.test(entry)) {
        throw new Refused("the LFS server returned invalid action headers");
      }
      headers[name.toLowerCase()] = entry;
    }
  }
  return { href: url, header: headers };
}

async function plan(
  endpoint: URL,
  authorization: string,
  ref: string,
  objects: readonly LfsObject[],
): Promise<Planned[]> {
  const body = Buffer.from(JSON.stringify({
    operation: "upload", transfers: ["basic"], ref: { name: ref }, hash_algo: "sha256",
    objects: objects.map(({ oid, size }) => ({ oid, size })),
  }));
  const reply = await exchange(new URL(`${endpoint.href}/objects/batch`), "POST", {
    Accept: LFS_JSON, "Content-Type": LFS_JSON, "Content-Length": body.length, Authorization: authorization,
    "User-Agent": "agent-push",
  }, body, API_TIMEOUT);
  if (reply.status < 200 || reply.status >= 300) throw new Refused(`GitHub's LFS batch API answered ${reply.status}`);
  let answer: Record<string, unknown>;
  try {
    answer = jsonObject(reply.text);
  } catch (error) {
    throw new Refused("GitHub's LFS batch API returned invalid JSON", { cause: error });
  }
  const transfer = answer["transfer"];
  if (transfer !== undefined && transfer !== "basic") throw new Refused("GitHub's LFS batch API chose an unsupported transfer");
  const listed = answer["objects"];
  if (!Array.isArray(listed)) throw new Refused("GitHub's LFS batch API returned no objects");
  const wanted = new Map(objects.map((object) => [object.oid, object]));
  const planned: Planned[] = [];
  const seen = new Set<string>();
  for (const entry of listed as unknown[]) {
    if (typeof entry !== "object" || entry === null) throw new Refused("GitHub's LFS batch API returned an invalid object");
    const { oid, size, error, actions, authenticated } = entry as Record<string, unknown>;
    const object = typeof oid === "string" ? wanted.get(oid) : undefined;
    if (object === undefined || size !== object.size || seen.has(object.oid)) {
      throw new Refused("GitHub's LFS batch API answered for an object it wasn't asked about");
    }
    seen.add(object.oid);
    if (error !== undefined) {
      const message = typeof error === "object" && error !== null ? String((error as Record<string, unknown>)["message"]).slice(0, 200) : "";
      throw new Refused(`GitHub refused LFS object ${object.oid}: ${message}`);
    }
    if (actions === undefined) continue;
    if (typeof actions !== "object" || actions === null) throw new Refused("GitHub's LFS batch API returned invalid actions");
    const { upload, verify } = actions as Record<string, unknown>;
    if (upload === undefined) continue;
    planned.push({
      object,
      upload: action(upload, endpoint),
      verify: verify === undefined ? undefined : action(verify, endpoint),
      authenticated: authenticated === true,
    });
  }
  if (seen.size !== wanted.size) throw new Refused("GitHub's LFS batch API left objects out of its reply");
  return planned;
}

// As git-lfs does, an action that brings no Authorization of its own, for an object the batch
// reply didn't mark authenticated, gets the push's credentials, but only on the batch API's own
// origin: GitHub's verify callback needs them, and they never go to a storage host.
function actionHeaders(
  action: Action,
  endpoint: URL,
  authorization: string,
  authenticated: boolean,
  own: Record<string, string | number>,
): OutgoingHttpHeaders {
  const headers: Record<string, string | number> = { "user-agent": "agent-push", ...action.header, ...own };
  if (headers["authorization"] === undefined && !authenticated && action.href.origin === endpoint.origin) {
    headers["authorization"] = authorization;
  }
  return headers;
}

function failure(text: string): string {
  try {
    const message = jsonObject(text)["message"];
    if (typeof message === "string") return `: ${message.replace(/[^\x20-\x7e]/g, " ").slice(0, 200)}`;
  } catch {
    // Only a JSON message is worth repeating.
  }
  return "";
}

// Uploads only after every object GitHub lacks is known to be here, so a refusal sends nothing.
export async function uploadObjects(options: {
  readonly endpoint: string;
  readonly token: string;
  readonly ref: string;
  readonly objects: readonly LfsObject[];
  readonly directory: string;
  readonly available: ReadonlySet<string>;
}): Promise<number> {
  const { token, ref, objects, directory, available } = options;
  const endpoint = new URL(options.endpoint.replace(/\/+$/, ""));
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const planned: Planned[] = [];
  for (let index = 0; index < objects.length; index += BATCH) {
    planned.push(...await plan(endpoint, authorization, ref, objects.slice(index, index + BATCH)));
  }
  const missing = planned.filter(({ object }) => !available.has(object.oid)).map(({ object }) => object.oid);
  if (missing.length > 0) {
    throw new Refused(`GitHub lacks ${missing.length} LFS object(s) this push points at and the checkout doesn't have them: `
      + `${missing.slice(0, 10).join(", ")}; run git lfs fetch or git lfs pull for them and push again`);
  }
  for (const { object, upload, verify, authenticated } of planned) {
    const sent = await exchange(upload.href, "PUT", actionHeaders(upload, endpoint, authorization, authenticated, {
      "content-type": "application/octet-stream", "content-length": object.size,
    }), { file: join(directory, object.oid) }, UPLOAD_TIMEOUT);
    if (sent.status < 200 || sent.status >= 300) {
      throw new Refused(`uploading LFS object ${object.oid} failed with ${sent.status}${failure(sent.text)}`);
    }
    if (verify !== undefined) {
      const body = Buffer.from(JSON.stringify({ oid: object.oid, size: object.size }));
      const checked = await exchange(verify.href, "POST", actionHeaders(verify, endpoint, authorization, authenticated, {
        accept: LFS_JSON, "content-type": LFS_JSON, "content-length": body.length,
      }), body, API_TIMEOUT);
      if (checked.status < 200 || checked.status >= 300) {
        throw new Refused(`verifying LFS object ${object.oid} failed with ${checked.status}${failure(checked.text)}`);
      }
    }
  }
  return planned.length;
}
