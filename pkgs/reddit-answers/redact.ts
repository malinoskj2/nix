export function redactValues(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("<redacted>");
  return out;
}

export function redact(text: string, secrets: readonly string[]): string {
  return redactValues(text, secrets)
    .replaceAll(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/gu, "<redacted>")
    .replaceAll(/\b(bearer\s+)\S+/giu, "$1<redacted>")
    .replaceAll(/\b(token_v2|loid|csrf_token|session_tracker|reddit_session|edgebucket|csv)=[^;\s]+/gu, "$1=<redacted>");
}
