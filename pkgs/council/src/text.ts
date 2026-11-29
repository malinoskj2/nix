import { readFile, writeFile } from "node:fs/promises";

export function trim(text: string): string {
  // Python's str.strip includes the ASCII information separators and excludes BOM.
  // eslint-disable-next-line no-control-regex -- str.strip treats these control characters as whitespace.
  return text.replaceAll(/^[\p{White_Space}\u001C-\u001F]+|[\p{White_Space}\u001C-\u001F]+$/gu, "");
}

export function decode(data: Uint8Array, errors: "strict" | "replace" = "replace"): string {
  return new TextDecoder("utf-8", { ignoreBOM: true, fatal: errors === "strict" }).decode(data);
}

export async function readText(path: string, errors?: "strict" | "replace"): Promise<string> {
  return decode(await readFile(path), errors).replaceAll(/\r\n?/gu, "\n");
}

function* codePoints(chunks: readonly string[]): Iterable<string> {
  for (const chunk of chunks) yield* chunk;
}

function describeSurrogates(chunks: readonly string[]): string {
  let start = -1;
  let end = 0;
  let code = "";
  for (const point of codePoints(chunks)) {
    if (/\p{Surrogate}/u.test(point)) {
      if (start === -1) {
        start = end;
        code = point.charCodeAt(0).toString(16);
      }
    } else if (start !== -1) {
      break;
    }
    end++;
  }
  return end - start === 1
    ? `character '\\u${code}' in position ${start}`
    : `characters in position ${start}-${end - 1}`;
}

export async function writeUtf8(path: string, text: string | readonly string[]): Promise<void> {
  const chunks = typeof text === "string" ? [text] : text;
  if (chunks.every((chunk) => chunk.isWellFormed())) {
    await writeFile(path, chunks.join(""));
    return;
  }

  // The strict writer opened the output before encoding, so a failed write leaves an empty file.
  await writeFile(path, "");
  const where = describeSurrogates(chunks);
  const error = new Error(`'utf-8' codec can't encode ${where}: surrogates not allowed`);
  error.name = "UnicodeEncodeError";
  throw error;
}

export function clip(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  let end = Math.min(limit, bytes.length);
  while ((bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end--;
  return bytes.toString("utf8", 0, end);
}
