import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { ArgumentError, parseArguments } from "./arguments.ts";
import type { BrowserOptions } from "./arguments.ts";
import { collect, errorName } from "./browser.ts";
import type { Collection } from "./browser.ts";
import { formatError, formatHelp } from "./diagnostics.ts";
import { isRecord, reportJson, select, utcIso } from "./records.ts";

const successfulStops = new Set(["search_exhausted", "collection_limit", "no_more_responses", "time_limit", "repeated_page"]);

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isRecord(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")) return false;
    throw error;
  }
}

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function run(
  argv: readonly string[], collector: (args: BrowserOptions) => Collection | Promise<Collection> = collect,
): Promise<CliResult> {
  try {
    const args = parseArguments(argv);
    if (args === "help") return { status: 0, stdout: formatHelp(), stderr: "" };
    if (await exists(args.outputDir)) throw new ArgumentError("output directory already exists; choose a fresh path");
    await mkdir(dirname(args.outputDir), { recursive: true });
    await mkdir(args.outputDir);

    let collection: Collection;
    try {
      collection = await collector(args);
    } catch (error) {
      collection = { items: [], pages: 0, reason: "browser_start_failed", errors: [errorName(error)] };
    }
    const { items, pages, reason, errors } = collection;
    const selected = select(items, args);
    const report = reportJson({
      query: args.query,
      collected_at: utcIso(performance.timeOrigin + performance.now()),
      filters: {
        since: args.since,
        until: args.until,
        timezone: "UTC",
        min_views: args.minViews,
        min_likes: args.minLikes,
        sort: args.sort,
      },
      coverage: {
        exhaustive: false,
        stop_reason: reason,
        responses: pages,
        collected_videos: items.length,
        matching_videos: selected.length,
        errors,
        note: "Filtered browser-ranked results; not all TikTok videos or global popularity leaders.",
      },
      videos: selected,
    });
    // Lexical path normalization can change what '..' means after a symlink.
    await writeFile(`${args.outputDir}/results.json`, report, { flag: "wx" });
    await writeFile(`${args.outputDir}/links.txt`, selected.map((item) => `${item.url}\n`).join(""), { flag: "wx" });
    return { status: pages > 0 && successfulStops.has(reason) ? 0 : 2, stdout: report, stderr: "" };
  } catch (error) {
    if (!(error instanceof ArgumentError)) throw error;
    return { status: 2, stdout: "", stderr: formatError(error.message) };
  }
}

if (import.meta.main) {
  const { status, stdout, stderr } = await run(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = status;
}
