import { AnswersError } from "../reddit-answers/session.ts";
import type { ErrorKind } from "../reddit-answers/session.ts";

export type ReadErrorKind = Exclude<ErrorKind, "quota" | "answer_error"> | "not_found" | "fallback_failed";

export class ReadError extends Error {
  readonly kind: ReadErrorKind;

  constructor(kind: ReadErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export function readErrorOf(error: unknown, signal: AbortSignal): ReadError {
  if (error instanceof ReadError) return error;
  if (error instanceof AnswersError) {
    if (error.status === 404) return new ReadError("not_found", error.message);
    return new ReadError(error.kind === "quota" || error.kind === "answer_error" ? "changed" : error.kind, error.message);
  }
  const name = error instanceof Error ? error.name : "unknown error";
  if (signal.aborted || name === "TimeoutError" || name === "AbortError") return new ReadError("timeout", "gave up after the timeout");
  return new ReadError("changed", `unexpected failure: ${name}`);
}
