import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostAllowed } from "./config.ts";
import type { Allowance, Config } from "./config.ts";
import { covers, Ledger, RETENTION, utcDay } from "./ledger.ts";
import type { SubmitRecord } from "./ledger.ts";
import {
  clip, ENDPOINT, isObject, MAX_UPLOAD, MAX_UPLOAD_TOTAL, MAX_UPLOADS, money, object, Refused, REQUEST_ID, string, UPLOAD_REF, usd,
} from "./protocol.ts";
import type { Caller, FileFrame, JsonObject, Log } from "./protocol.ts";

export type Http = (url: string, init: RequestInit) => Promise<Response>;

export interface Upload {
  name: string;
  contentType: string;
  data: string;
}

export interface Download extends FileFrame {
  path: string;
}

export interface ResultReply {
  reply: JsonObject;
  files: Download[];
  cleanup: () => Promise<void>;
}

const QUEUE_TIMEOUT = 60_000;
const DOWNLOAD_TIMEOUT = 300_000;
const MAX_JSON = 16 * 1024 * 1024;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function safeName(url: URL, index: number, used: Set<string>): string {
  const base = decodeURIComponent(url.pathname.split("/").pop() ?? "").replaceAll(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "");
  let name = base.slice(-100) || `output-${index}`;
  if (used.has(name)) name = `${index}-${name}`.slice(0, 110);
  used.add(name);
  return name;
}

async function readJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > MAX_JSON) throw new Refused("fal sent an oversized response");
  const text = await response.text();
  if (text.length > MAX_JSON) throw new Refused("fal sent an oversized response");
  return JSON.parse(text);
}

function falError(status: number, body: unknown): string {
  const raw = object(body);
  const detail = raw["detail"] ?? object(raw["error"])["message"] ?? raw["error"] ?? body;
  const text = clip(detail, 400);
  if (status === 403 && /exhausted balance|insufficient|locked/i.test(text)) {
    return `fal refused (403 ${text}): the fal account needs credits. Don't retry; tell the user`;
  }
  return `fal answered ${status}: ${text}`;
}

export function outputUrls(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value) && !found.includes(value)) found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) outputUrls(item, found);
  } else if (isObject(value)) {
    for (const item of Object.values(value)) outputUrls(item, found);
  }
  return found;
}

export class Fal {
  private readonly config: Config;
  private readonly ledger: Ledger;
  private readonly http: Http;
  private readonly log: Log;
  private readonly now: () => number;
  private keys = new Set<string>();

  constructor(config: Config, ledger: Ledger, http: Http, log: Log, now: () => number = Date.now) {
    this.config = config;
    this.ledger = ledger;
    this.http = http;
    this.log = log;
    this.now = now;
  }

  private async key(): Promise<string> {
    const key = (await readFile(this.config.keyFile, "utf8")).trim();
    if (key === "" || /\s/.test(key)) throw new Refused("the fal key isn't deployed; ask Jesse to add it with secret add");
    this.keys.add(key);
    return key;
  }

  redact(text: string): string {
    let result = text.replaceAll(/\bKey\s+[^\s"',)]+/g, "Key [redacted]");
    for (const key of this.keys) result = result.replaceAll(key, "[redacted]");
    return result;
  }

  private queueUrl(value: unknown): string | null {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      return url.origin === this.config.queueUrl && url.username === "" ? url.href : null;
    } catch {
      return null;
    }
  }

  private async queue(url: string | null, method: string, what: string): Promise<{ status: number; body: unknown }> {
    if (url === null || this.queueUrl(url) === null) throw new Refused(`no fal queue URL on record to ${what}`);
    const response = await this.http(url, {
      method,
      headers: { Authorization: `Key ${await this.key()}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(QUEUE_TIMEOUT),
    });
    let body: unknown = null;
    try {
      body = await readJson(response);
    } catch (error) {
      if (error instanceof Refused) throw error;
    }
    return { status: response.status, body };
  }

  // Fails closed: a name the config doesn't hold refuses every submit through that socket.
  private allowance(name: string | null): Allowance | null {
    if (name === null) return null;
    const found = this.config.allowances.find((entry) => entry.name === name);
    if (found === undefined) throw new Refused(`the fal allowance ${clip(name, 60)} isn't configured; ask the user`);
    return found;
  }

  private allowanceActive(allowance: Allowance | null): allowance is Allowance {
    const now = this.now();
    return allowance !== null && now >= allowance.since && now < allowance.expires;
  }

  models(allowanceName: string | null = null): JsonObject {
    const spent = this.ledger.spent(utcDay(this.now()));
    const allowance = this.allowance(allowanceName);
    const used = allowance === null ? null : this.ledger.allowanceSpent(allowance);
    return {
      ...(allowance === null || used === null ? {} : {
        allowance: {
          name: allowance.name, budgetUsd: allowance.budgetUsd, spentUsd: used.usd,
          remainingUsd: money(Math.max(0, allowance.budgetUsd - used.usd)), active: this.allowanceActive(allowance),
          since: new Date(allowance.since).toISOString(), expires: new Date(allowance.expires).toISOString(),
        },
      }),
      ok: true,
      endpoints: Object.entries(this.config.endpoints).map(([id, endpoint]) => ({ id, ...endpoint })),
      others: "any other endpoint is allowed when fal's pricing estimate can price the request",
      limits: this.config.limits,
      today: { spentUsd: spent.usd, requests: spent.requests },
    };
  }

  list(limit: unknown): JsonObject {
    const count = typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 20;
    return {
      ok: true,
      requests: this.ledger.records.slice(-count).reverse().map((record) => ({
        requestId: record.requestId, endpoint: record.endpoint, status: record.status, lastStatus: record.lastStatus ?? null,
        costUsd: record.cost, at: new Date(record.ts).toISOString(), caller: record.caller.root || record.caller.cwd,
        sandbox: record.caller.sandbox, error: record.error ?? null,
      })),
    };
  }

  private units(endpoint: string, input: JsonObject): number {
    const { unitField, maxUnits } = this.config.endpoints[endpoint]!;
    if (unitField === null) return 1;
    const value = input[unitField] ?? 1;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maxUnits) {
      throw new Refused(`${unitField} must be an integer from 1 to ${maxUnits} for ${endpoint}`);
    }
    return value;
  }

  // Options that cost extra add to the base price; a set field counts unless it is false, null, 0, "" or [].
  private configuredCost(endpoint: string, input: JsonObject): number {
    const { price, surcharges } = this.config.endpoints[endpoint]!;
    let total = price;
    for (const { fields, values, add, perItem } of surcharges) {
      let count = 0;
      for (const field of fields) {
        const value = input[field];
        const items = Array.isArray(value) ? value : [value];
        const matching = items.filter((item) => item !== undefined && item !== null && item !== false && item !== 0 && item !== ""
          && (values === null || values.includes(String(item).toLowerCase()))).length;
        count = perItem ? count + matching : Math.max(count, Math.min(matching, 1));
      }
      total += add * count;
    }
    return total * this.units(endpoint, input);
  }

  // fal's estimate only ever raises a known worst case, and prices endpoints without one.
  private async estimate(endpoint: string, input: JsonObject): Promise<{ cost: number | null; reason: string }> {
    try {
      const response = await this.http(`${this.config.apiUrl}/v1/models/pricing/estimate`, {
        method: "POST",
        headers: { Authorization: `Key ${await this.key()}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ items: [{ endpoint_id: endpoint, input }] }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return { cost: null, reason: `the estimate API answered ${response.status}` };
      const body = object(await readJson(response));
      const item = object((Array.isArray(body["items"]) ? body["items"] : [])[0]);
      // A partial estimate leaves out what it can't predict, so it is no price at all.
      if (item["status"] !== "complete") {
        const error = object(item["error"]);
        return { cost: null, reason: clip(string(error["type"]) || string(error["code"]) || string(error["message"]) || string(item["status"]) || "no estimate", 120) };
      }
      const amounts = [item["cost_subtotal"], item["cost_total"]].filter((value) => value !== null && value !== undefined).map(Number);
      if (amounts.length === 0 || !amounts.every((value) => Number.isFinite(value) && value >= 0)) {
        return { cost: null, reason: "the estimate had no usable amount" };
      }
      return { cost: Math.max(...amounts), reason: "" };
    } catch (error) {
      if (error instanceof Refused && /key isn't deployed/.test(error.message)) throw error;
      const message = this.redact(String(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : error)).slice(0, 300);
      this.log({ event: "estimate-failed", endpoint, error: message });
      return { cost: null, reason: "the estimate API didn't answer" };
    }
  }

  // Only to tell the caller what fal lists; a unit price without the request's quantity is no price.
  private async listPrice(endpoint: string): Promise<string> {
    try {
      const response = await this.http(`${this.config.apiUrl}/v1/models/pricing?${new URLSearchParams({ endpoint_id: endpoint }).toString()}`, {
        method: "GET",
        headers: { Authorization: `Key ${await this.key()}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return "";
      const body = object(await readJson(response));
      const price = object((Array.isArray(body["prices"]) ? body["prices"] : []).find((entry) => object(entry)["endpoint_id"] === endpoint));
      const unitPrice = Number(price["unit_price"]);
      if (!Number.isFinite(unitPrice)) return "";
      return ` fal lists ${String(unitPrice)} ${clip(string(price["currency"]) || "USD", 8)} per ${clip(string(price["unit"]) || "unit", 40)}.`;
    } catch {
      return "";
    }
  }

  // An active allowance replaces only the daily dollar cap, with a budget for its whole window; its
  // spend still counts toward everyone's day, so other callers never get more than before. Its socket
  // refuses everything outside the window, and while the allowance is configured, a shared-socket
  // caller that says it is in the worktree is held to the budget as well as the daily cap.
  private checkCaps(cost: number, endpoint: string, allowance: Allowance | null, caller: Caller): void {
    const { perRequestUsd, perDayUsd, perDayRequests } = this.config.limits;
    if (cost > perRequestUsd) {
      throw new Refused(`${endpoint} would cost up to ${usd(cost)}, over the ${usd(perRequestUsd)} per-request cap`);
    }
    const spent = this.ledger.spent(utcDay(this.now()));
    if (spent.requests + 1 > perDayRequests) throw new Refused(`today's cap of ${perDayRequests} fal requests is used up (UTC day)`);
    if (allowance !== null) {
      if (!this.allowanceActive(allowance)) {
        throw new Refused(`the ${allowance.name} fal allowance runs from ${new Date(allowance.since).toISOString()} to ${new Date(allowance.expires).toISOString()}, so its socket refuses every submit now; ask the user`);
      }
      this.checkBudget(allowance, cost);
      return;
    }
    if (money(spent.usd + cost) > perDayUsd) {
      throw new Refused(`${usd(cost)} more would pass today's ${usd(perDayUsd)} fal cap (${usd(spent.usd)} spent, UTC day)`);
    }
    for (const entry of this.config.allowances) {
      if (covers(entry, caller)) this.checkBudget(entry, cost);
    }
  }

  private checkBudget(allowance: Allowance, cost: number): void {
    // Older submits may have left the ledger, so the budget can no longer be counted.
    if (this.now() - allowance.since >= RETENTION) {
      throw new Refused(`the ${allowance.name} fal allowance is too old to count; ask the user to remove it`);
    }
    const used = this.ledger.allowanceSpent(allowance);
    if (money(used.usd + cost) > allowance.budgetUsd) {
      throw new Refused(`${usd(cost)} more would pass the ${allowance.name} allowance of ${usd(allowance.budgetUsd)} (${usd(used.usd)} used since ${new Date(allowance.since).toISOString()}); ask the user`);
    }
  }

  private async upload(file: Upload): Promise<string> {
    const bytes = Buffer.from(file.data, "base64");
    const initiate = await this.http(`${this.config.restUrl}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
      method: "POST",
      headers: { Authorization: `Key ${await this.key()}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ content_type: file.contentType, file_name: file.name }),
      redirect: "error",
      signal: AbortSignal.timeout(QUEUE_TIMEOUT),
    });
    const body = object(await readJson(initiate).catch(() => null));
    if (!initiate.ok) throw new Refused(`fal refused the upload of ${file.name}: ${falError(initiate.status, body)}`);
    const uploadUrl = new URL(string(body["upload_url"]) || "invalid:");
    const fileUrl = new URL(string(body["file_url"]) || "invalid:");
    if (!hostAllowed(uploadUrl, this.config.uploadHosts)) {
      throw new Refused(`fal gave an upload URL on ${uploadUrl.hostname || "no host"}, outside agentBroker.fal.uploadHosts`);
    }
    if (!hostAllowed(fileUrl, this.config.outputHosts)) {
      throw new Refused(`fal gave a file URL on ${fileUrl.hostname || "no host"}, outside agentBroker.fal.outputHosts`);
    }
    // Presigned: the key never goes to the upload host.
    const put = await this.http(uploadUrl.href, {
      method: "PUT",
      headers: { "Content-Type": file.contentType },
      body: bytes,
      redirect: "error",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT),
    });
    if (!put.ok) throw new Refused(`the upload of ${file.name} failed with ${put.status}`);
    return fileUrl.href;
  }

  private checkUploads(value: unknown): Upload[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_UPLOADS) throw new Refused(`at most ${MAX_UPLOADS} uploads`);
    let total = 0;
    return value.map((entry) => {
      const { name, contentType, data } = object(entry);
      if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,120}$/.test(name)
          || typeof contentType !== "string" || !/^[a-z]+\/[A-Za-z0-9.+-]+$/.test(contentType)
          || typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
        throw new Refused("bad upload: needs a plain file name, a content type and base64 data");
      }
      const size = Math.floor(data.length * 3 / 4);
      total += size;
      if (size > MAX_UPLOAD || total > MAX_UPLOAD_TOTAL) throw new Refused(`uploads are limited to ${MAX_UPLOAD >> 20} MiB each and ${MAX_UPLOAD_TOTAL >> 20} MiB in all`);
      return { name, contentType, data };
    });
  }

  private substitute(value: unknown, urls: readonly string[], used: Set<number>): unknown {
    if (typeof value === "string") {
      const match = UPLOAD_REF.exec(value);
      if (match === null) return value;
      const index = Number(match[1]);
      if (index >= urls.length) throw new Refused(`${value} names no upload`);
      used.add(index);
      return urls[index];
    }
    if (Array.isArray(value)) return value.map((item) => this.substitute(item, urls, used));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.substitute(v, urls, used)]));
    return value;
  }

  async submit(request: JsonObject, caller: Caller, allowanceName: string | null = null): Promise<JsonObject> {
    const allowance = this.allowance(allowanceName);
    const endpoint = string(request["endpoint"]);
    if (!ENDPOINT.test(endpoint)) throw new Refused(`${clip(endpoint, 120) || "that"} isn't a fal endpoint id, such as owner/model/task`);
    const known = Object.hasOwn(this.config.endpoints, endpoint);
    const input = request["input"];
    if (!isObject(input)) throw new Refused("the input must be a JSON object");
    const uploads = this.checkUploads(request["uploads"]);
    const configured = known ? money(this.configuredCost(endpoint, input)) : 0;
    const resubmit = request["resubmit"] === true;
    const inputHash = sha256(`${endpoint}\n${canonical(input)}\n${uploads.map((file) => sha256(Buffer.from(file.data, "base64"))).join(",")}`);

    const guard = () => {
      const earlier = this.ledger.duplicate(endpoint, inputHash, this.now());
      if (earlier !== undefined && !resubmit) {
        throw new Refused(earlier.status === "submitted"
          ? `the same input went to ${endpoint} as ${earlier.requestId} at ${new Date(earlier.ts).toISOString()}; use fal status/result on it. Pass --resubmit only if the user wants to pay for it again`
          : `an earlier identical submit to ${endpoint} (${earlier.requestId ?? "no request id"}) is uncertain and may have been billed; check fal's dashboard. Pass --resubmit only if the user wants to pay for it again`);
      }
    };
    guard();
    this.checkCaps(configured, endpoint, allowance, caller);

    const urls: string[] = [];
    for (const file of uploads) urls.push(await this.upload(file));
    const used = new Set<number>();
    const payload = this.substitute(input, urls, used);
    if (used.size !== uploads.length) throw new Refused("every upload must be referenced in the input");

    const estimated = await this.estimate(endpoint, object(payload));
    if (!known && estimated.cost === null) {
      throw new Refused(`fal can't price ${endpoint} for this input (${estimated.reason}), and it has no known price, so it wasn't submitted.${await this.listPrice(endpoint)} It needs a price entry in agentBroker.fal.endpoints (hosts/common/optional/agent-fal-endpoints.nix); ask the user`);
    }
    const cost = money(Math.max(configured, estimated.cost ?? 0));

    const record = await this.ledger.withLock(() => {
      guard();
      this.checkCaps(cost, endpoint, allowance, caller);
      const entry: SubmitRecord = {
        id: randomUUID(), requestId: null, endpoint, inputHash, cost, status: "submitting", ts: this.now(), caller,
        statusUrl: null, responseUrl: null, cancelUrl: null,
        ...(allowance === null ? {} : { allowance: allowance.name }),
      };
      this.ledger.records.push(entry);
      this.ledger.save(this.now());
      return entry;
    });
    this.log({ event: "submit", endpoint, cost, caller, uploads: uploads.length, allowance: allowance?.name ?? null });

    let response: Response;
    let body: unknown = null;
    try {
      response = await this.http(`${this.config.queueUrl}/${endpoint}`, {
        method: "POST",
        headers: { Authorization: `Key ${await this.key()}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(QUEUE_TIMEOUT),
      });
      body = await readJson(response).catch(() => null);
    } catch (error) {
      return this.settle(record, "uncertain", `no answer from fal: ${clip(error instanceof Error ? error.message : error, 200)}`);
    }

    const answer = object(body);
    const requestId = string(answer["request_id"]);
    if (response.ok && REQUEST_ID.test(requestId)) {
      record.requestId = requestId;
      record.statusUrl = this.queueUrl(answer["status_url"]);
      record.responseUrl = this.queueUrl(answer["response_url"]);
      record.cancelUrl = this.queueUrl(answer["cancel_url"]);
      const offOrigin = [answer["status_url"], answer["response_url"]].some((url) => url !== undefined && this.queueUrl(url) === null);
      return this.settle(record, "submitted", offOrigin ? "fal returned queue URLs off its queue origin; they won't be followed" : undefined);
    }
    if (response.ok) return this.settle(record, "uncertain", "fal accepted the submit without a usable request id");
    // A 4xx is fal refusing the submit outright; a 5xx or timeout may still have queued it.
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      return this.settle(record, "rejected", falError(response.status, body));
    }
    return this.settle(record, "uncertain", falError(response.status, body));
  }

  private async settle(record: SubmitRecord, status: SubmitRecord["status"], error?: string): Promise<JsonObject> {
    await this.ledger.withLock(() => {
      record.status = status;
      if (error !== undefined) record.error = error;
      this.ledger.save(this.now());
    });
    this.log({ event: status, endpoint: record.endpoint, requestId: record.requestId, cost: record.cost, error: error ?? null });
    if (status === "rejected") throw new Refused(error ?? "fal refused the submit");
    if (status === "uncertain") {
      throw new Refused(`${error ?? "fal's answer was unclear"}. The submit may have been queued and billed (${usd(record.cost)} counted); it won't be resubmitted. Check fal's dashboard or ask the user before trying again`);
    }
    return {
      ok: true, requestId: record.requestId, endpoint: record.endpoint, costUsd: record.cost,
      ...(error === undefined ? {} : { warning: error }),
    };
  }

  private known(request: JsonObject): SubmitRecord {
    const requestId = string(request["requestId"]);
    if (!REQUEST_ID.test(requestId)) throw new Refused("that isn't a fal request id");
    const record = this.ledger.byRequestId(requestId);
    if (record === undefined) throw new Refused(`${requestId} wasn't submitted through this broker`);
    return record;
  }

  async status(request: JsonObject): Promise<JsonObject> {
    const record = this.known(request);
    const url = record.statusUrl === null ? null : `${record.statusUrl}${request["logs"] === true ? "?logs=1" : ""}`;
    const { status, body } = await this.queue(url, "GET", "check");
    if (status < 200 || status >= 300) throw new Refused(falError(status, body));
    const answer = object(body);
    const state = clip(answer["status"], 40);
    await this.ledger.withLock(() => {
      record.lastStatus = state;
      this.ledger.save(this.now());
    });
    return {
      ok: true, requestId: record.requestId, endpoint: record.endpoint, status: state,
      queuePosition: typeof answer["queue_position"] === "number" ? answer["queue_position"] : null,
      error: answer["error"] === undefined ? null : clip(answer["error"], 1000),
      logs: Array.isArray(answer["logs"]) ? answer["logs"].slice(-50).map((entry) => clip(object(entry)["message"], 500)) : [],
    };
  }

  async cancel(request: JsonObject): Promise<JsonObject> {
    const record = this.known(request);
    const { status, body } = await this.queue(record.cancelUrl, "PUT", "cancel");
    this.log({ event: "cancel", requestId: record.requestId, status });
    return { ok: status < 500, requestId: record.requestId, httpStatus: status, status: clip(object(body)["status"], 40) };
  }

  private async fetchResult(request: JsonObject) {
    const record = this.known(request);
    const { status, body } = await this.queue(record.responseUrl, "GET", "fetch the result of");
    if (status < 200 || status >= 300) throw new Refused(falError(status, body));
    return { ok: true, requestId: record.requestId, endpoint: record.endpoint, result: body };
  }

  async manifest(request: JsonObject): Promise<JsonObject> {
    const reply = await this.fetchResult(request);
    const outputs = outputUrls(reply.result).map((url) => clip(url, 500));
    this.log({ event: "manifest", requestId: reply.requestId, outputs: outputs.length });
    return { ...reply, outputs };
  }

  async result(request: JsonObject): Promise<ResultReply> {
    const reply = await this.fetchResult(request);
    let urls = outputUrls(reply.result);
    const single = request["op"] === "output";
    if (single) {
      const index = request["index"];
      if (typeof index !== "number" || !Number.isInteger(index) || index < 1 || index > urls.length) {
        throw new Refused(`no such output. List outputs with fal result ${reply.requestId} --manifest`);
      }
      urls = [urls[index - 1]!];
    }
    const limit = single ? this.config.maxOutputBytes : this.config.maxDownloadBytes;
    const directory = await mkdtemp(join(tmpdir(), "fal-result-"));
    const cleanup = async () => rm(directory, { recursive: true, force: true });
    const files: Download[] = [];
    const skipped: { url: string; reason: string }[] = [];
    const names = new Set<string>();
    let total = 0;
    try {
      for (const raw of urls) {
        const url = URL.parse(raw);
        if (url === null || !hostAllowed(url, this.config.outputHosts)) {
          if (single) throw new Refused("the selected output is not on a fal output host");
          skipped.push({ url: clip(raw, 500), reason: "not on a fal output host" });
          continue;
        }
        if (files.length >= this.config.maxFiles) {
          skipped.push({ url: clip(raw, 500), reason: "too many files" });
          continue;
        }
        const name = safeName(url, files.length, names);
        const path = join(directory, `${files.length}`);
        const size = await this.download(url, path, limit - total);
        if (size === null) {
          const hint = single ? "" : `. Use fal result ${reply.requestId} --manifest then --output N for one file at a time`;
          throw new Refused(`the outputs exceed the broker's ${limit} byte download limit${hint}`);
        }
        total += size;
        files.push({ name, size, url: url.href, path });
      }
    } catch (error) {
      await cleanup();
      throw error;
    }
    this.log({ event: "result", requestId: reply.requestId, files: files.length, bytes: total, skipped: skipped.length });
    return {
      reply: { ...reply, skipped },
      files,
      cleanup,
    };
  }

  // Output hosts get no key, and a redirect is followed only to another output host.
  private async download(start: URL, path: string, budget: number): Promise<number | null> {
    let url = start;
    for (let hop = 0; hop < 4; hop++) {
      const response = await this.http(url.href, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
      if (response.status >= 300 && response.status < 400) {
        const next = new URL(response.headers.get("location") ?? "invalid:", url);
        await response.body?.cancel();
        if (!hostAllowed(next, this.config.outputHosts)) throw new Refused(`${url.hostname} redirected off fal's output hosts`);
        url = next;
        continue;
      }
      if (!response.ok || response.body === null) throw new Refused(`downloading ${url.href} failed with ${response.status}`);
      const file = await open(path, "wx", 0o600);
      let size = 0;
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          size += chunk.length;
          if (size > budget) return null;
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      return size;
    }
    throw new Refused(`${start.href} redirected too often`);
  }
}
