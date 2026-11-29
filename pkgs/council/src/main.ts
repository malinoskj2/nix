import { randomBytes } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { argv, cwd, env, stderr, stdout } from "node:process";
import { decimalInteger, formatHelp, formatUsage, parseArguments, UsageError } from "./arguments.ts";
import { gitRoot } from "./execution.ts";
import { describeError, errorCode, inputPath, resolvePath } from "./files.ts";
import { runMember } from "./member.ts";
import type { Member } from "./arguments.ts";
import type { MemberResult } from "./member.ts";
import { report } from "./report.ts";
import { readText, trim } from "./text.ts";

const PREAMBLE = `You are one member of a review council. Two other models answer the same request independently, and the caller weighs all three.
Work read-only: never edit, create or delete files, commit, push or change any state. Reading files and running read-only commands is fine.
Answer from the repository and the context given here: don't search the web or fetch URLs, and keep your investigation proportionate, since the caller is waiting on all three answers.
Answer the request below. For a review, list each finding with its location, what is wrong, a concrete failure scenario and your confidence. Say plainly when you find nothing.
`;

async function buildPrompt(promptFile: string, contextFiles: readonly string[]): Promise<string> {
  const prompt = inputPath(promptFile);
  const contexts = contextFiles.map(inputPath);
  let size = 0;
  for (const path of [prompt, ...contexts]) size += (await stat(path)).size;
  if (size > 400_000) throw new UsageError(`prompt and context total ${size} bytes, over 400000; pass less context`);

  const parts = [PREAMBLE, `## Request\n\n${await readText(prompt, "strict")}`];
  for (const path of contexts) {
    parts.push(`## Context: ${await resolvePath(path)}\n\n${await readText(path, "strict")}`);
  }
  return parts.join("\n\n");
}

function defaultParent(): string {
  const root = gitRoot();
  return join(root === undefined ? cwd() : trim(root), ".tmp", "council");
}

async function newRunDirectory(parent: string): Promise<string> {
  await mkdir(parent, { recursive: true });
  const now = new Date();
  const stamp = [now.getMonth() + 1, now.getDate(), "-", now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((part) => String(part).padStart(typeof part === "number" ? 2 : 1, "0")).join("");
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = randomBytes(6).toString("base64url").toLowerCase().replaceAll("-", "_");
    const path = join(parent, `${now.getFullYear()}${stamp}-${suffix}`);
    try {
      await mkdir(path, { mode: 0o700 });
      return await resolvePath(path);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
  throw new Error(`Could not allocate a fresh run directory in ${parent}`);
}

async function prepareOutDir(requested: string | undefined): Promise<string> {
  if (requested !== undefined && requested !== "") {
    const path = await resolvePath(requested);
    await mkdir(dirname(path), { recursive: true });
    try {
      await mkdir(path);
    } catch (error) {
      if (errorCode(error) === "EEXIST") throw new UsageError(`--out-dir ${path} already exists; give a new directory`);
      throw error;
    }
    return path;
  }

  return newRunDirectory(defaultParent());
}

function terminalColumns(): number {
  const { COLUMNS: setting = "" } = env;
  const width = Number(decimalInteger(setting) ?? "0");
  return width > 0 ? width : stdout.columns || 80;
}

async function main(): Promise<number> {
  const args = parseArguments(argv.slice(3));
  if (args === "help") {
    stdout.write(formatHelp(terminalColumns()));
    return 0;
  }

  const prompt = await buildPrompt(args.promptFile, args.contextFiles);
  const outDir = await prepareOutDir(args.outDir);
  const promptPath = join(outDir, "prompt.md");
  await writeFile(promptPath, prompt, { flag: "wx", mode: 0o600 });

  const completed = new Map<Member, MemberResult>();
  // Duplicate report entries share the result from the single backend per member.
  const jobs = [];
  for (const member of new Set(args.members)) {
    jobs.push(runMember(member, { prompt, promptPath, outDir, timeout: args.timeout }));
  }
  for (const result of await Promise.all(jobs)) completed.set(result.member, result);
  const results = args.members.map((member) => {
    const result = completed.get(member);
    if (result === undefined) throw new Error(`Missing result for ${member}`);
    return result;
  });
  await report(results, outDir);
  const failed = results.filter(({ status }) => status !== "ok").length;
  return failed === 0 ? 0 : failed === results.length ? 4 : 3;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof UsageError) {
    stderr.write(`${formatUsage(terminalColumns())}\ncouncil.py: error: ${error.message}\n`);
    process.exitCode = 2;
  } else {
    stderr.write(`${describeError(error)}\n`);
    process.exitCode = 1;
  }
}
