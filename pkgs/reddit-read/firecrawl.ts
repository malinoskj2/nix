import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isRecord } from "../reddit-answers/stream.ts";

export interface Browser {
  readonly html: (url: string) => Promise<string>;
  readonly close: () => Promise<void>;
}

export class BrowserError extends Error {}

const startupMs = 20_000;
const scrapeMs = 60_000;
const stopMs = 2000;

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new BrowserError("no free local port");
  return address.port;
}

function serviceEnvironment(env: NodeJS.ProcessEnv, home: string, token: string): NodeJS.ProcessEnv {
  const {
    FIRECRAWL_API_KEY: _key,
    FIRECRAWL_API_URL: _url,
    FIRECRAWL_CLI_CREDENTIALS: _credentials,
    FIRECRAWL_LOCAL_ALLOW_PRIVATE: _private,
    ...rest
  } = env;
  return { ...rest, FIRECRAWL_CLOUD: "off", FIRECRAWL_LOCAL_HOME: home, FIRECRAWL_LOCAL_TOKEN: token };
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (!isRecord(error) || error["code"] !== "ESRCH") throw error;
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(stopMs, undefined, { ref: false })]);
  }
  killGroup(child);
}

async function healthy(base: string, headers: Record<string, string>, child: ChildProcess, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + startupMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      throw new BrowserError("firecrawl-local exited while starting");
    }
    try {
      const response = await fetch(`${base}/health`, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      signal.throwIfAborted();
    }
    await sleep(100, undefined, { signal });
  }
  throw new BrowserError("firecrawl-local did not start in time");
}

export function rawHtmlOf(body: unknown): string {
  if (!isRecord(body)) throw new BrowserError("firecrawl-local answered with something other than an object");
  const data = isRecord(body["data"]) ? body["data"] : {};
  const warning = body["warning"] ?? data["warning"];
  if (body["success"] !== true) {
    const reason = typeof body["error"] === "string" ? body["error"] : "no reason given";
    throw new BrowserError(`firecrawl-local could not read the page: ${reason.slice(0, 200)}`);
  }
  if (typeof warning === "string" && warning !== "") throw new BrowserError(`firecrawl-local warned: ${warning.slice(0, 200)}`);
  const html = data["rawHtml"];
  if (typeof html !== "string" || html === "") throw new BrowserError("firecrawl-local returned no HTML");
  return html;
}

export async function startFirecrawl(signal: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<Browser> {
  const binary = env["REDDIT_READ_FIRECRAWL"];
  const setpriv = env["REDDIT_READ_SETPRIV"];
  if (!binary || !setpriv) throw new BrowserError("this build has no firecrawl-local");
  const port = await freePort();
  const home = await mkdtemp(join(tmpdir(), "reddit-read-"));
  const token = randomBytes(24).toString("hex");
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  // Its own process group lets one kill reach Chromium; pdeathsig covers this CLI being killed outright.
  const child = spawn(setpriv, ["--pdeathsig", "TERM", "--", binary, "serve", "--host", "127.0.0.1", "--port", String(port)], {
    detached: true,
    env: serviceEnvironment(env, home, token),
    stdio: "ignore",
  });
  child.on("error", () => undefined);
  const onExit = (): void => {
    killGroup(child);
  };
  process.once("exit", onExit);
  const close = async (): Promise<void> => {
    await stop(child);
    process.removeListener("exit", onExit);
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    await healthy(base, headers, child, signal);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    html: async (url) => {
      let body: unknown;
      try {
        const response = await fetch(`${base}/v2/scrape`, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({ url, formats: ["rawHtml"], onlyMainContent: false, timeout: scrapeMs }),
        });
        body = await response.json();
      } catch (error) {
        signal.throwIfAborted();
        throw new BrowserError(`firecrawl-local did not answer: ${error instanceof Error ? error.message : "unknown error"}`);
      }
      return rawHtmlOf(body);
    },
  };
}
