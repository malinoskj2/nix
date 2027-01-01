import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.ts";
import { send } from "./http.ts";
import type { Outgoing } from "./http.ts";
import { clip, isObject, object, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

const RETRY = new Set([408, 429, 500, 502, 503, 504]);
const ALREADY_EXISTS = 6;
const MAX_ANSWER = 4 * 1024 * 1024;
const MAX_LOGIN = 64 * 1024;

export class ColabError extends Error {
  readonly reason: string | undefined;
  readonly status: number | undefined;
  // Google answered a request for a machine with no, as opposed to a request that went wrong.
  readonly denied: boolean;

  constructor(message: string, { reason, status, denied = false }: { reason?: string | undefined; status?: number | undefined; denied?: boolean } = {}) {
    super(message);
    this.reason = reason;
    this.status = status;
    this.denied = denied;
  }
}

export interface Runtime {
  url: string;
  token: string;
  expires: number;
}

export interface Operation {
  name: string;
  done: boolean;
}

interface Login {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  version: string;
}

// Reasons arrive either as an HTTP error or inside a finished operation, in the same details list.
function refused(what: string, value: unknown, status?: number): ColabError {
  const error = object(value);
  const details = Array.isArray(error["details"]) ? error["details"].map(object) : [];
  const reason = string(details.find((detail) => typeof detail["reason"] === "string")?.["reason"]) || string(error["status"])
    || (typeof error["code"] === "number" ? `CODE_${error["code"]}` : undefined);
  return new ColabError(clip(`${what}: ${reason ?? status ?? ""} ${string(error["message"])}`.trim()), { reason, status, denied: status === undefined });
}

function answer(body: Buffer): JsonObject | undefined {
  const text = body.toString("utf8").replace(/^\)\]\}'\n/, "");
  try {
    return text === "" ? {} : object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export class Google {
  private readonly config: Config;
  private readonly secrets = new Set<string>();
  private access = { token: "", expires: 0, version: "" };

  constructor(config: Config) {
    this.config = config;
  }

  // Nothing a caller or the journal sees may hold the login or a token made from it.
  redact(text: string): string {
    let clean = text;
    for (const secret of this.secrets) clean = clean.replaceAll(secret, "[redacted]");
    return clean;
  }

  hide(secret: string): void {
    if (secret.length >= 8) this.secrets.add(secret);
  }

  private async login(): Promise<Login | null> {
    let text: string;
    try {
      const file = await open(this.config.loginFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_LOGIN) return null;
        text = await file.readFile("utf8");
      } finally {
        await file.close();
      }
    } catch {
      return null;
    }
    let raw: JsonObject;
    try {
      raw = object(JSON.parse(text));
    } catch {
      return null;
    }
    const [clientId, clientSecret, refreshToken] = [string(raw["client_id"]), string(raw["client_secret"]), string(raw["refresh_token"])];
    if (clientId === "" || clientSecret === "" || refreshToken === "") return null;
    this.hide(clientSecret);
    this.hide(refreshToken);
    return { clientId, clientSecret, refreshToken, version: createHash("sha256").update(`${clientId}\n${refreshToken}`).digest("hex") };
  }

  async hasLogin(): Promise<boolean> {
    return (await this.login()) !== null;
  }

  private async bearer(): Promise<string> {
    const login = await this.login();
    const { token, expires, version } = this.access;
    // After a sign-out the last access token still has to delete the machine.
    if (Date.now() < expires - 300_000 && (login === null || login.version === version)) return token;
    if (login === null) throw new ColabError("there is no Colab sign-in on the host. Ask Jesse to run colab whoami on the desktop", { reason: "NO_LOGIN" });
    const reply = await send(new URL(this.config.tokenUrl), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: login.clientId, client_secret: login.clientSecret, refresh_token: login.refreshToken, grant_type: "refresh_token",
      }).toString(),
      timeout: 30_000, most: MAX_ANSWER,
    });
    const fresh = answer(reply.body);
    if (reply.status !== 200 || typeof fresh?.["access_token"] !== "string") {
      throw new ColabError(`Google refused the Colab sign-in (HTTP ${reply.status}). Ask Jesse to run colab whoami on the desktop`, {
        status: reply.status, ...(RETRY.has(reply.status) ? {} : { reason: "NO_LOGIN" }),
      });
    }
    const seconds = typeof fresh["expires_in"] === "number" ? fresh["expires_in"] : 0;
    this.access = { token: fresh["access_token"], expires: Date.now() + seconds * 1000, version: login.version };
    this.hide(this.access.token);
    return this.access.token;
  }

  private async call(base: "api" | "notebook", path: string, options: { method?: string; json?: unknown; signal?: AbortSignal | undefined; tries?: number } = {}): Promise<JsonObject> {
    const { method = "GET", json, signal, tries = 5 } = options;
    const url = new URL(path, base === "api" ? this.config.apiUrl : this.config.notebookUrl);
    for (let attempt = 1; ; attempt++) {
      let failure: unknown;
      try {
        const outgoing: Outgoing = {
          method, timeout: 90_000, most: MAX_ANSWER, signal,
          headers: {
            Accept: "application/json", Authorization: `Bearer ${await this.bearer()}`,
            ...(json === undefined ? {} : { "Content-Type": "application/json" }),
            ...(base === "api" ? { "X-Goog-User-Project": this.config.project } : {}),
          },
          body: json === undefined ? undefined : JSON.stringify(json),
        };
        const { status, body } = await send(url, outgoing);
        const data = answer(body);
        if (status >= 200 && status < 300) {
          if (data === undefined) throw new ColabError(`unreadable answer from ${url.host}`, { reason: "UNREADABLE" });
          return data;
        }
        failure = refused(`${method} ${url.pathname}`, data?.["error"], status);
        if (!RETRY.has(status)) throw failure;
      } catch (error) {
        signal?.throwIfAborted();
        if (error === failure || (error instanceof ColabError && error.reason !== undefined)) throw error;
        failure = error;
      }
      if (attempt >= tries) throw failure;
      await sleep(Math.min(30_000, 1000 * 2 ** attempt) * this.config.pace, undefined, { signal });
    }
  }

  async specs(): Promise<JsonObject[]> {
    const { runtimeSpecs } = await this.call("api", "/v1beta/runtimespecs");
    return (Array.isArray(runtimeSpecs) ? runtimeSpecs : []).map(object).filter((spec) => spec["eligible"] === true).map((spec) => object(spec["key"]));
  }

  // The caller picks both IDs, so the machine can be deleted even when this answer never arrives, and
  // asking again returns the first request's operation instead of a second machine.
  async create(id: string, requestId: string, runtimeSpec: unknown, signal?: AbortSignal): Promise<Operation | null> {
    try {
      const query = new URLSearchParams({ runtimeId: id, requestId });
      return this.operationOf(await this.call("api", `/v1beta/runtimes?${query.toString()}`, { method: "POST", json: { runtimeSpec }, signal }));
    } catch (error) {
      if (error instanceof ColabError && error.status === 409) return null;
      throw error;
    }
  }

  private operationOf(value: JsonObject): Operation {
    const name = string(value["name"]);
    if (!/^operations\/[\w.-]{1,200}$/.test(name)) throw new ColabError("Google answered without an operation", { reason: "UNREADABLE" });
    const error = object(value["error"]);
    if (value["done"] === true && value["error"] !== undefined && error["code"] !== ALREADY_EXISTS) throw refused("Colab refused a machine", error);
    return { name, done: value["done"] === true };
  }

  async awaitOperation(name: string, signal?: AbortSignal): Promise<Operation> {
    return this.operationOf(await this.call("api", `/v1beta/${name}:wait?timeout=30s`, { signal }));
  }

  // Whether Google still works on it. An operation that failed is over too.
  async finished(name: string): Promise<boolean | undefined> {
    try {
      return (await this.call("api", `/v1beta/${name}`))["done"] === true;
    } catch (error) {
      if (error instanceof ColabError && error.status === 404) return undefined;
      throw error;
    }
  }

  async get(id: string, signal?: AbortSignal): Promise<Runtime> {
    const info = object((await this.call("api", `/v1beta/runtimes/${id}`, { signal }))["connectionInfo"]);
    const [url, token] = [string(info["url"]), string(info["token"])];
    if (url === "" || token === "") throw new ColabError("Google gave no address for the machine", { reason: "UNREADABLE" });
    this.hide(token);
    return { url: this.machineUrl(url), token, expires: Date.parse(string(info["expireTime"])) || Date.now() + 1800_000 };
  }

  private machineUrl(value: string): string {
    const url = new URL(value);
    const known = url.protocol === "https:" && url.username === "" && url.password === ""
      && this.config.machineHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
    if (!known && url.origin !== this.config.apiUrl) {
      throw new ColabError(`${url.hostname} isn't in agentBroker.colab.machineHosts`, { reason: "UNKNOWN_HOST" });
    }
    return url.href.replace(/\/$/, "");
  }

  async remove(id: string): Promise<void> {
    await this.call("api", `/v1beta/runtimes/${id}?allowMissing=true`, { method: "DELETE" });
  }

  async listed(id: string): Promise<boolean> {
    let page = "";
    for (let pages = 0; pages < 20; pages++) {
      const answer = await this.call("api", `/v1beta/runtimes${page === "" ? "" : `?pageToken=${encodeURIComponent(page)}`}`);
      const runtimes = answer["runtimes"] ?? [];
      if (!Array.isArray(runtimes)) throw new ColabError("Google gave no list of machines", { reason: "UNREADABLE" });
      if (runtimes.some((runtime) => object(runtime)["name"] === `runtimes/${id}`)) return true;
      page = string(answer["nextPageToken"]);
      if (page === "") return false;
    }
    throw new ColabError("Google's list of machines doesn't end", { reason: "UNREADABLE" });
  }

  async balance(): Promise<{ units: number; hourly: number } | null> {
    try {
      const info = await this.call("notebook", "/tun/m/ccu-info?authuser=0", { tries: 2 });
      const [units, hourly] = [info["currentBalance"], info["consumptionRateHourly"]];
      return isObject(info) && typeof units === "number" && typeof hourly === "number" ? { units, hourly } : null;
    } catch {
      return null;
    }
  }
}
