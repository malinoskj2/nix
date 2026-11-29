import type { ChildProcess } from "node:child_process";
import { open } from "node:fs/promises";
import { constants, devNull } from "node:os";
import { join } from "node:path";
import { kill } from "node:process";
import { setTimeout } from "node:timers/promises";
import type { Member } from "./arguments.ts";
import { spawnBackend, waitForExec } from "./execution.ts";
import { describeError, errorCode, readOptionalText } from "./files.ts";
import { AUTH_FIX, awaitsGeminiSignIn, geminiArgs, installGeminiAgent, saveGeminiAnswer } from "./gemini.ts";
import { decode, trim } from "./text.ts";

export const labels: Readonly<Record<Member, string>> = {
  codex: "Codex gpt-6.2-sol (medium)",
  claude: "Claude Opus 5.5 (medium)",
  gemini: "Gemini 4 Neon (high)",
};

interface MemberRequest {
  readonly prompt: string;
  readonly promptPath: string;
  readonly outDir: string;
  readonly timeout: bigint;
}

export interface MemberResult {
  readonly member: Member;
  readonly status: string;
  readonly seconds: number;
  readonly answer: string;
  readonly log: string;
  readonly logTail?: string;
}

function command(member: Member, request: MemberRequest, answer: string): [string, ...string[]] {
  switch (member) {
    case "codex": return [
      "codex", "exec", "--model", "gpt-6.2-sol", "-c", 'model_reasoning_effort="medium"',
      "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "--color", "never", "-o", answer, "-",
    ];
    case "claude": return [
      "claude", "-p", "--model", "claude-opus-5-5", "--effort", "medium", "--permission-mode", "plan",
      "--tools", "Read,Grep,Glob", "--no-session-persistence", "--output-format", "text",
    ];
    case "gemini": return ["agy", ...geminiArgs(request)];
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return kill(-pid, signal);
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    throw error;
  }
}

async function stopGroup(pid: number): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!signalGroup(pid, signal)) return;
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      if (!signalGroup(pid, 0)) return;
      await setTimeout(50);
    }
  }
}

interface Deadline {
  readonly timeout: bigint;
  readonly log: string;
  readonly stream: string | undefined;
}

function deadlineFor(timeout: bigint): number {
  const seconds = Number(timeout);
  if (!Number.isFinite(seconds)) {
    const error = new Error("int too large to convert to float");
    error.name = "OverflowError";
    throw error;
  }
  return performance.now() + seconds * 1000;
}

async function watchDeadline({ timeout, log, stream }: Deadline, deadline: number, signal: AbortSignal): Promise<string> {
  do {
    const delay = Math.min(stream === undefined ? 2_147_483_647 : 500, deadline - performance.now());
    await setTimeout(Math.ceil(delay), undefined, { signal });
    if (stream !== undefined && await awaitsGeminiSignIn(log, stream)) return AUTH_FIX;
  } while (performance.now() < deadline);
  return timedOut(timeout);
}

function timedOut(timeout: bigint): string {
  return `failed: timed out after ${timeout}s`;
}

async function waitForMember(child: ChildProcess, exe: string, deadline: Deadline): Promise<string> {
  const exited = new Promise<string>((resolve) => {
    child.once("exit", (code, signal) => {
      const status = signal === null ? code : -constants.signals[signal];
      resolve(status === 0 ? "ok" : `failed: exit ${status}`);
    });
  });

  const controller = new AbortController();
  try {
    const error = await waitForExec(child);
    if (error !== 0) {
      await exited;
      if (error === constants.errno.ENOENT) return `failed: ${exe} not found on PATH`;
      throw Object.assign(new Error(`Could not execute ${exe}`), { errno: -error, path: exe });
    }
    return await Promise.race([exited, watchDeadline(deadline, deadlineFor(deadline.timeout), controller.signal)]);
  } finally {
    controller.abort();
    if (child.pid !== undefined) await stopGroup(child.pid);
  }
}

async function launch(member: Member, request: MemberRequest, result: Pick<MemberResult, "answer" | "log">, stream: string): Promise<string> {
  const backend = command(member, request, result.answer);

  await using input = await open(member === "gemini" ? devNull : request.promptPath, "r");
  await using log = await open(result.log, "wx");
  if (member === "gemini") {
    const conflict = await installGeminiAgent();
    if (conflict !== undefined) return `failed: ${conflict}`;
  }
  await using output = member === "codex" ? undefined : await open(member === "gemini" ? stream : result.answer, "wx");

  // File descriptors keep stdin and descendants' output independent of the CLI's event loop.
  if (backend.some((arg) => arg.includes("\u0000"))) return "failed: ValueError: embedded null byte";
  const child = spawnBackend(backend, [input.fd, output?.fd ?? log.fd, log.fd]);
  return await waitForMember(child, backend[0], {
    timeout: request.timeout, log: result.log, stream: member === "gemini" ? stream : undefined,
  });
}

async function failureTail(log: string): Promise<string | undefined> {
  const tail = Buffer.alloc(600);
  await using file = await open(log, "r");
  const { size } = await file.stat();
  const { bytesRead } = await file.read(tail, 0, tail.length, Math.max(0, size - tail.length));
  return trim(decode(tail.subarray(0, bytesRead))) || undefined;
}

async function completeStatus({ member, status, answer, stream, timeout }: {
  member: Member; status: string; answer: string; stream: string; timeout: bigint;
}): Promise<string> {
  if (member === "gemini") {
    const error = await saveGeminiAnswer(stream, answer);
    if (error !== undefined) {
      const failure = error.startsWith("print timeout") ? timedOut(timeout) : status === "ok" ? `failed: ${error}` : status;
      return (await readOptionalText(answer)) === undefined ? failure : `${failure} (partial answer kept)`;
    }
  }
  if (status === "ok" && !trim((await readOptionalText(answer)) ?? "")) return "failed: empty answer";
  return status;
}

export async function runMember(member: Member, request: MemberRequest): Promise<MemberResult> {
  const answer = join(request.outDir, `${member}.md`);
  const log = join(request.outDir, `${member}.log`);
  const stream = join(request.outDir, `${member}.jsonl`);
  const files = { member, answer, log };
  const start = performance.now();
  try {
    const launched = await launch(member, request, files, stream);
    const status = await completeStatus({ member, status: launched, answer, stream, timeout: request.timeout });
    const logTail = status === "ok" || status === AUTH_FIX ? undefined : await failureTail(log);
    const seconds = Math.round((performance.now() - start) / 1000);
    return { ...files, status, seconds, ...(logTail === undefined ? {} : { logTail }) };
  } catch (error) {
    return { ...files, status: `failed: ${describeError(error)}`, seconds: 0 };
  }
}
