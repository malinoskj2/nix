import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fetchFullReport, listDisclosed, parseReportId } from "./hackerone.ts";
import { mapLimit, type RetryOptions } from "./http.ts";
import { formatBounty, renderIndex, renderReport, reportFileName } from "./render.ts";
import type { HacktivityItem } from "./types.ts";

const USAGE = `Usage: h1-reports <command> [options]

Commands:
  list <program-handle> [--json]           List a program's disclosed reports
  get <report-id|url> [--out dir] [--json] Write one report as Markdown
  export <program-handle> [--out dir]      Export every disclosed report plus index.md
         [--force] [--concurrency n] [--json]

Options:
  --out dir          Output directory (default: current dir for get, ./<handle> for export)
  --force            Re-export reports that already have a file
  --concurrency n    Parallel report fetches for export (default 2, max 4)
  --json             get: also save the raw JSON next to the .md; list: print JSON
  -q, --quiet        Less progress output
`;

const log = (msg: string) => process.stderr.write(`${msg}\n`);

async function atomicWrite(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, "utf8");
  await rename(tmp, path);
}

async function existingReportFiles(dir: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return map;
  }
  for (const name of names) {
    const m = /^(\d+)-.*\.md$/.exec(name);
    if (m) map.set(m[1]!, name);
  }
  return map;
}

export async function cmdList(handle: string, json: boolean, opts: RetryOptions): Promise<void> {
  const items = await listDisclosed(handle, opts);
  if (json) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return;
  }
  const rows = items.map((it) => [it.id, (it.disclosedAt ?? "").slice(0, 10) || "—", it.severity ?? "—", formatBounty(it), it.title.replace(/\s+/g, " ")]);
  const header = ["ID", "DISCLOSED", "SEVERITY", "BOUNTY", "TITLE"];
  const widths = header.slice(0, 4).map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (r: string[]) => r.map((c, i) => (i < 4 ? c.padEnd(widths[i]!) : c)).join("  ");
  process.stdout.write([fmt(header), ...rows.map(fmt)].join("\n") + "\n");
  log(`${items.length} disclosed reports for ${handle}`);
}

export async function cmdGet(idArg: string, outDir: string, json: boolean, opts: RetryOptions): Promise<void> {
  const id = parseReportId(idArg);
  const data = await fetchFullReport(id, opts);
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, reportFileName(id, data.report.title));
  await atomicWrite(file, renderReport(data));
  if (json) await atomicWrite(file.replace(/\.md$/, ".json"), JSON.stringify(data, null, 2) + "\n");
  process.stdout.write(`${file}\n`);
}

export interface ExportOptions {
  force: boolean;
  concurrency: number;
  json: boolean;
  quiet: boolean;
  pauseMs?: number;
}

export async function cmdExport(handle: string, outDir: string, { force, concurrency, json, quiet, pauseMs = 250 }: ExportOptions, opts: RetryOptions): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const items = await listDisclosed(handle, opts);
  log(`${items.length} disclosed reports for ${handle}`);
  const files = await existingReportFiles(outDir);
  const todo = force ? items : items.filter((it) => !files.has(it.id));
  log(`${items.length - todo.length} already exported, ${todo.length} to fetch`);
  const failures: { item: HacktivityItem; error: string }[] = [];
  let done = 0;
  await mapLimit(todo, concurrency, async (item) => {
    let status = "ok";
    try {
      const data = await fetchFullReport(Number(item.id), opts);
      const name = reportFileName(item.id, data.report.title ?? item.title);
      const stale = files.get(item.id);
      await atomicWrite(join(outDir, name), renderReport(data));
      if (json) await atomicWrite(join(outDir, name.replace(/\.md$/, ".json")), JSON.stringify(data, null, 2) + "\n");
      if (stale && stale !== name) {
        await rm(join(outDir, stale), { force: true });
        await rm(join(outDir, stale.replace(/\.md$/, ".json")), { force: true });
      }
      files.set(item.id, name);
    } catch (e) {
      failures.push({ item, error: (e as Error).message });
      status = "FAILED";
    }
    done++;
    if (!quiet) log(`[${done}/${todo.length}] ${item.id} ${status}`);
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
  });
  await atomicWrite(join(outDir, "index.md"), renderIndex(handle, items, files));
  log(`wrote ${files.size} report files and index.md to ${outDir}`);
  for (const f of failures) log(`failed ${f.item.id}: ${f.error}`);
  if (failures.length) process.exitCode = 1;
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      force: { type: "boolean", short: "f", default: false },
      concurrency: { type: "string", short: "c", default: "2" },
      json: { type: "boolean", default: false },
      quiet: { type: "boolean", short: "q", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [cmd, arg] = positionals;
  if (values.help || !cmd) {
    process.stdout.write(USAGE);
    return;
  }
  const opts: RetryOptions = { log: values.quiet ? undefined : log };
  const concurrency = Math.min(4, Math.max(1, Number.parseInt(values.concurrency!, 10) || 2));
  if (!arg) throw new Error(`missing argument for ${cmd}\n\n${USAGE}`);
  switch (cmd) {
    case "list":
      return cmdList(arg, values.json!, opts);
    case "get":
      return cmdGet(arg, resolve(values.out ?? "."), values.json!, opts);
    case "export":
      return cmdExport(arg, resolve(values.out ?? arg), { force: values.force!, concurrency, json: values.json!, quiet: values.quiet! }, opts);
    default:
      throw new Error(`unknown command: ${cmd}\n\n${USAGE}`);
  }
}

