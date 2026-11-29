import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import type { BrowserType, Page, Response } from "playwright-core";

import type { BrowserOptions } from "./arguments.ts";
import { isRecord, parsePayload, quote, videos } from "./records.ts";
import type { Video } from "./records.ts";

const paths = new Set(["/api/search/general/full/", "/api/search/item/full/"]);
const resultKeys = ["data", "item_list", "search_item_list"];
const blockedStatuses = new Set([401, 403, 429]);
// eslint-disable-next-line @typescript-eslint/strict-void-return -- execFile supplies a custom promisifier for stdout and stderr.
const exec = promisify(execFile);

export function searchResponse(url: string, query: string): boolean {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.hostname !== "www.tiktok.com" && parsed.hostname !== "www.tiktok.com.")) return false;
  if (!paths.has(parsed.pathname.split(";", 1)[0] ?? "")) return false;

  const keywords = parsed.searchParams.getAll("keyword").filter((keyword) => keyword !== "");
  return keywords.length === 1 && keywords[0] === query;
}

export interface Collection {
  readonly items: Video[];
  readonly pages: number;
  readonly reason: string;
  readonly errors: string[];
}

async function chromiumPath(): Promise<string | undefined> {
  const executable = process.env["TIKTOK_CHROMIUM"] ?? "chromium";
  const path = process.env["PATH"] ?? "/bin:/usr/bin";
  const candidates = executable.includes("/") ? [executable]
    : path === "" ? [] : path.split(delimiter).map((dir) => `${dir === "" ? "." : dir}/${executable}`);
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      // Resolve the parent through the filesystem before handing off to Playwright and script interpreters.
      if ((await stat(candidate)).isFile()) return join(await realpath(dirname(candidate)), basename(candidate));
    } catch (error) {
      if (!isRecord(error) || typeof error["code"] !== "string") throw error;
      // Match executable lookup on PATH, including inaccessible or dangling candidates.
    }
  }
  return undefined;
}

class UnknownProfileHome extends Error {
  override readonly name = "RuntimeError";
}

async function accountHome(user: string): Promise<string> {
  try {
    const { stdout } = await exec("getent", ["--", "passwd", user]);
    const fields = stdout.split(":");
    const home = fields[5];
    if (fields[0] === user && home !== undefined) return home;
  } catch (error) {
    if (!isRecord(error) || error["code"] !== 2) throw error;
  }
  throw new UnknownProfileHome(`could not determine home directory for ${user}`);
}

export async function profilePath(profile: string): Promise<string> {
  if (!profile.startsWith("~")) return profile || ".";
  const slash = profile.indexOf("/");
  const user = slash < 0 ? profile.slice(1) : profile.slice(1, slash);
  const home = user === "" ? homedir() : await accountHome(user);
  return `${home}${slash < 0 ? "" : profile.slice(slash)}`;
}

export function errorName(error: unknown): string {
  if (isRecord(error)) {
    switch (error["code"]) {
      case "EACCES":
      case "EPERM": return "PermissionError";
      case "EEXIST": return "FileExistsError";
      case "ENOENT": return "FileNotFoundError";
      case "ENOTDIR": return "NotADirectoryError";
      default: break;
    }
  }
  return error instanceof Error ? error.name : "Error";
}

type Batch = { readonly kind: "page"; readonly videos: Video[]; readonly exhausted: boolean }
  | { readonly kind: "stop"; readonly reason: string };

async function readBatch(response: Response, deadline: number, signal: AbortSignal): Promise<Batch> {
  if (response.status() !== 200) return { kind: "stop", reason: "search_http_error" };

  const timer = new AbortController();
  try {
    const text = await Promise.race([
      response.text(),
      setTimeout(Math.max(0, deadline - performance.now()), null, { signal: AbortSignal.any([signal, timer.signal]) }),
    ]);
    if (text === null) return { kind: "stop", reason: "time_limit" };
    const payload = parsePayload(text);
    if (!isRecord(payload)) return { kind: "stop", reason: "invalid_search_response" };

    const code = payload["status_code"];
    if (Object.hasOwn(payload, "status_code") && code !== 0 && code !== false) {
      return { kind: "stop", reason: "search_api_error" };
    }
    const lists = resultKeys.filter((key) => Object.hasOwn(payload, key)).map((key) => payload[key]);
    if (lists.length === 0 || !lists.every(Array.isArray)) return { kind: "stop", reason: "unsupported_search_response" };
    const batch = [...videos(payload)];
    if (lists.some((list) => list.length > 0) && batch.length === 0) return { kind: "stop", reason: "no_video_records" };

    const more = payload["has_more"];
    return { kind: "page", videos: batch, exhausted: more === false || more === 0 || more === "0" };
  } catch {
    return { kind: "stop", reason: "invalid_search_response" };
  } finally {
    timer.abort();
  }
}

async function scrollStop(page: Page, args: BrowserOptions, progress: Progress): Promise<string | undefined> {
  if (await page.locator('iframe[src*="captcha"], [id*="captcha-verify"]').count()) return "verification_required";
  if (page.url().includes("/login") || await page.getByText("Log in to search", { exact: false }).count()) return "login_required";
  if (progress.exhausted) return "search_exhausted";
  if (progress.pages >= args.maxPages || progress.found.size >= args.maxVideos) return "collection_limit";
  return undefined;
}

interface Progress {
  readonly found: Map<string, Video>;
  readonly drain: () => Promise<string | undefined>;
  pages: number;
  stopped: string | undefined;
  exhausted: boolean;
}

async function scroll(page: Page, args: BrowserOptions, progress: Progress, deadline: number): Promise<string> {
  let idle = 0;
  while (progress.stopped === undefined && performance.now() < deadline) {
    const before = progress.pages;
    await page.waitForTimeout(2000);
    const accessStop = await progress.drain();
    if (accessStop !== undefined) return accessStop;

    // Yield control to the user when the site asks for verification or login.
    const stop = await scrollStop(page, args, progress);
    if (stop !== undefined) return stop;
    idle = before === progress.pages ? idle + 1 : 0;
    if (idle >= 5) return progress.pages > 0 ? "no_more_responses" : "no_search_responses";
    await page.mouse.wheel(0, 1800);
  }
  return progress.stopped ?? "time_limit";
}

async function browse(page: Page, args: BrowserOptions, deadline: number): Promise<Collection> {
  const seen = new Set<string>();
  let queued = 0;
  const reading = new AbortController();
  let pending = Promise.resolve();
  const progress: Progress = {
    found: new Map(), pages: 0, stopped: undefined, exhausted: false,
    drain: async () => {
      await pending;
      return reading.signal.aborted ? progress.stopped : undefined;
    },
  };

  const responseReceived = (response: Response): void => {
    if (progress.stopped !== undefined || progress.pages >= args.maxPages || !searchResponse(response.url(), args.query)) return;

    const status = response.status();
    if (blockedStatuses.has(status)) {
      // Access failures arrive in headers and take priority over bodies still in flight.
      progress.stopped = `http_${status}`;
      reading.abort();
      return;
    }
    if (queued >= args.maxPages) return;
    queued += 1;

    // Playwright emits headers before the body arrives. Apply batches in arrival order.
    pending = pending.then(async () => {
      if (reading.signal.aborted || progress.stopped !== undefined) return;
      const batch = await readBatch(response, deadline, reading.signal);
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- A response event can abort while readBatch is awaiting its body.
      if (reading.signal.aborted) return;
      if (batch.kind === "stop") {
        progress.stopped = batch.reason;
        return;
      }

      progress.pages += 1;
      const signature = batch.videos.map((video) => video.id).join(",");
      if (signature && seen.has(signature)) {
        progress.stopped = "repeated_page";
        return;
      }
      seen.add(signature);
      for (const video of batch.videos) {
        if (progress.found.size >= args.maxVideos) break;
        progress.found.set(video.id, video);
      }
      progress.exhausted = batch.exhausted;
    });
  };

  const errors: string[] = [];
  let reason: string;
  page.on("response", responseReceived);
  try {
    const navigation = await page.goto(`https://www.tiktok.com/search?q=${quote(args.query)}`, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(30_000, args.timeout * 1000),
    });
    await pending;
    reason = navigation && navigation.status() >= 400
      ? `navigation_http_${navigation.status()}`
      : await scroll(page, args, progress, deadline);
  } catch (error) {
    errors.push(errorName(error));
    reason = "browser_error";
  } finally {
    page.off("response", responseReceived);
    if (reading.signal.aborted && progress.stopped !== undefined) reason = progress.stopped;
    reading.abort();
  }
  return { items: [...progress.found.values()], pages: progress.pages, reason, errors };
}

export async function collect(args: BrowserOptions, browser?: Pick<BrowserType, "launchPersistentContext">): Promise<Collection> {
  const deadline = performance.now() + args.timeout * 1000;
  const chromium = browser ?? (await import("playwright-core")).chromium;
  const profile = await profilePath(args.profile);
  await mkdir(dirname(profile), { recursive: true });
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const executable = await chromiumPath();
  const context = await chromium.launchPersistentContext(await realpath(profile), {
    ...(executable === undefined ? {} : { executablePath: executable }),
    headless: !args.headed,
    chromiumSandbox: !args.noSandbox,
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    return await browse(page, args, deadline);
  } catch (error) {
    return { items: [], pages: 0, reason: "browser_error", errors: [errorName(error)] };
  } finally {
    await context.close();
  }
}
