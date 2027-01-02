import { SessionError } from "./session.ts";
import type { ErrorKind } from "./session.ts";

export type ReadErrorKind = ErrorKind | "not_found" | "fallback_failed";

export class ReadError extends Error {
  readonly kind: ReadErrorKind;

  constructor(kind: ReadErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export function readErrorOf(error: unknown, signal: AbortSignal): ReadError {
  if (error instanceof ReadError) return error;
  if (error instanceof SessionError) {
    if (error.status === 404) return new ReadError("not_found", error.message);
    return new ReadError(error.kind, error.message);
  }
  const name = error instanceof Error ? error.name : "unknown error";
  if (signal.aborted || name === "TimeoutError" || name === "AbortError") return new ReadError("timeout", "gave up after the timeout");
  return new ReadError("changed", `unexpected failure: ${name}`);
}
