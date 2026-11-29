import { randomBytes } from "node:crypto";
import { link, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorCode, readOptionalText } from "./files.ts";
import { readText, trim, writeUtf8 } from "./text.ts";

const AGENT = "council-member-7c41e9";
const MARKER = "# Written by the council command, which rewrites this file; rename it to keep your own agent.";
const AGENT_FILE = `---
${MARKER}
name: ${AGENT}
description: Read-only member of the council skill's review panel.
tools: [read_file]
subagent: false
hidden: true
---
# ${AGENT}

You review code and answer design questions read-only, from the repository and the context you are given.
`;

const AUTH_PROMPT = "Authentication required. Please visit the URL to log in:";
export const AUTH_FIX = "failed: agy is not signed in; run `agy` on the host and sign in (a sandbox copies the login when it starts)";

export function geminiArgs({ prompt, promptPath, timeout }: { prompt: string; promptPath: string; timeout: bigint }): string[] {
  const text = Buffer.byteLength(prompt) > 100_000
    ? `Read the file ${promptPath} and follow the instructions in it exactly.`
    : prompt;
  return [
    "--agent", AGENT, "--model", "gemini-4-neon-high", "--output-format", "stream-json",
    "--print-timeout", `${timeout > 15n ? timeout - 15n : 1n}s`, `-p=${text}`,
  ];
}

export async function installGeminiAgent(): Promise<string | undefined> {
  const directory = join(homedir(), ".gemini/config/agents");
  const path = join(directory, `${AGENT}.md`);
  await mkdir(directory, { recursive: true });
  const temp = join(directory, `.${AGENT}.${randomBytes(8).toString("hex")}`);
  const file = await open(temp, "wx", 0o600);
  try {
    {
      await using prepared = file;
      await prepared.writeFile(AGENT_FILE);
    }
    // Publish the fully written file without replacing any concurrent install.
    try {
      await link(temp, path);
      return undefined;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }

    const current = await readText(path);
    if (current === AGENT_FILE) return undefined;
    if (current && !lines(current).includes(MARKER)) {
      return `${path} exists and wasn't written by council; move it aside and rerun`;
    }
    await rename(temp, path);
    return undefined;
  } finally {
    await rm(temp, { force: true });
  }
}

export async function awaitsGeminiSignIn(log: string, stream: string): Promise<boolean> {
  return (await stat(stream)).size === 0 && (await readText(log)).split("\n").includes(AUTH_PROMPT);
}

function lines(text: string): string[] {
  // eslint-disable-next-line no-control-regex -- Python splitlines recognizes these record separators.
  return text.split(/[\n\v\f\u001C-\u001E\u0085\u2028\u2029]/u);
}

type GeminiEvent =
  | { readonly kind: "response"; readonly value: unknown }
  | { readonly kind: "error"; readonly message: unknown }
  | { readonly kind: "delta"; readonly step: string | number | null; readonly text: string }
  | { readonly kind: "read"; readonly path: string };

function pythonType(value: unknown): string {
  if (value === null) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  return "dict";
}

function field(value: unknown, key: string): unknown {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
  }
  const error = new Error(`'${pythonType(value)}' object has no attribute 'get'`);
  error.name = "AttributeError";
  throw error;
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function present(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

function decodeResult(result: unknown): GeminiEvent {
  const fields = result === undefined ? {} : result;
  const status = field(fields, "status");
  if (status !== "SUCCESS") {
    const error = field(fields, "error");
    return { kind: "error", message: present(error) ? error : present(status) ? status : "unknown error" };
  }
  const response = field(fields, "response");
  return { kind: "response", value: response === undefined ? "" : response };
}

function decodeDelta(update: unknown): GeminiEvent | undefined {
  const text = field(update, "text_delta");
  if (!present(text)) return undefined;
  if (typeof text !== "string") throw new TypeError(`can only concatenate str (not "${pythonType(text)}") to str`);
  const step = field(update, "step_index") ?? null;
  if (typeof step === "boolean") return { kind: "delta", step: Number(step), text };
  if (typeof step === "string" || typeof step === "number" || step === null) {
    return { kind: "delta", step, text };
  }
  throw new TypeError(`unhashable type: '${pythonType(step)}'`);
}

function decodeEvent(line: string): GeminiEvent | undefined {
  const event = parseLine(line);
  if (event === undefined) return undefined;
  if (field(event, "event") === "result") return decodeResult(field(event, "result"));

  const step = field(event, "step_update");
  const update = present(step) ? step : {};
  const type = field(update, "step_type");
  if (type === "agent_response") return decodeDelta(update);
  if (type === "tool" && field(update, "state") === "DONE") {
    const info = field(update, "tool_info");
    const parameters = field(present(info) ? info : {}, "parameters");
    const path = field(parameters === undefined ? {} : parameters, "Path");
    if (typeof path === "string" && path !== "") return { kind: "read", path };
  }
  return undefined;
}

function trimmedDeltas(deltas: readonly string[]): string[] {
  const joined = deltas.join("");
  const body = trim(joined);
  if (body === "") return [];

  const start = joined.indexOf(body);
  const end = start + body.length;
  let offset = 0;
  // Keep frame boundaries so two individually invalid surrogates cannot form a valid pair.
  return deltas.map((delta) => {
    const piece = delta.slice(Math.max(0, start - offset), Math.max(0, end - offset));
    offset += delta.length;
    return piece;
  }).filter(Boolean);
}

async function savePartialAnswer(answer: string, steps: Iterable<readonly string[]>, paths: ReadonlySet<string>): Promise<void> {
  const bodies = Array.from(steps, trimmedDeltas).filter((deltas) => deltas.length > 0);
  if (bodies.length === 0 && paths.size === 0) return;

  let note = "> Partial answer: Gemini stopped before finishing.";
  if (paths.size > 0) {
    note += ` It had read ${paths.size} path(s): ${[...paths].map((path) => `\`${path}\``).join(", ")}.`;
  }
  const text = bodies.length > 0
    ? bodies.flatMap((deltas, index) => index === 0 ? deltas : ["\n\n", ...deltas])
    : ["(no answer text yet)"];
  await writeUtf8(answer, [`${note}\n\n`, ...text, "\n"]);
}

export async function saveGeminiAnswer(stream: string, answer: string): Promise<string | undefined> {
  const events = await readOptionalText(stream);
  if (events === undefined) return undefined;
  const steps = new Map<string | number | null, string[]>();
  const paths = new Set<string>();
  let final: unknown = null;
  let error: unknown;
  for (const line of lines(events)) {
    const event = decodeEvent(line);
    switch (event?.kind) {
      case "response": final = event.value; break;
      case "error": error = event.message; break;
      case "delta": {
        const deltas = steps.get(event.step) ?? [];
        deltas.push(event.text);
        steps.set(event.step, deltas);
        break;
      }
      case "read": paths.add(event.path); break;
      case undefined: break;
    }
  }

  if (final !== null) {
    if (typeof final !== "string") throw new TypeError(`data must be str, not ${pythonType(final)}`);
    await writeUtf8(answer, final);
    return undefined;
  }
  await savePartialAnswer(answer, steps.values(), paths);
  if (error === undefined) return "no result";
  if (typeof error === "string") return error;
  const invalidStatus = new Error(`'${pythonType(error)}' object has no attribute 'startswith'`);
  invalidStatus.name = "AttributeError";
  throw invalidStatus;
}
