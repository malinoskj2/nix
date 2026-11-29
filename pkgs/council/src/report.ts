import { join } from "node:path";
import { stdout } from "node:process";
import { readOptionalText } from "./files.ts";
import { labels } from "./member.ts";
import type { MemberResult } from "./member.ts";
import { clip, trim, writeUtf8 } from "./text.ts";

const STDOUT_BUDGET = 9_000;

export async function report(results: readonly MemberResult[], outDir: string): Promise<void> {
  const path = join(outDir, "council.md");
  const status = results.map((result) =>
    `- ${labels[result.member]}: ${result.status} in ${result.seconds}s, answer ${result.answer}, log ${result.log}`);
  const sections = [];
  for (const result of results) {
    let body = (await readOptionalText(result.answer)) ?? "";
    if (result.status !== "ok") {
      body = `${trim(body) ? `${body}\n\n` : ""}Log tail:\n\n${result.logTail ?? "(empty)"}`;
    }
    sections.push({
      head: `## ${labels[result.member]} (${result.status})`,
      body: trim(body),
      notice: `\n[truncated; full text in ${result.answer}]`,
    });
  }

  const full = [`# Council: ${outDir}\n`, status.join("\n"), ...sections.map(({ head, body }) => `${head}\n\n${body}`)];
  await writeUtf8(path, `${full.join("\n\n")}\n`);

  const header = [`Council output: ${path}`, ...status].join("\n");
  const fixed = sections.reduce((total, { head, notice }) => total + Buffer.byteLength(head + notice) + 4,
    Buffer.byteLength(header) + 1);
  const budget = Math.max(0, Math.floor((STDOUT_BUDGET - fixed) / sections.length));
  const snippets = sections.map(({ head, body, notice }) =>
    `\n\n${head}\n\n${Buffer.byteLength(body) > budget ? clip(body, budget) + notice : body}`);
  stdout.write(clip(`${header}${snippets.join("")}\n`, STDOUT_BUDGET));
}
