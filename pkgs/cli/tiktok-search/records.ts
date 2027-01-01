export const sorts = ["views", "likes", "created_timestamp"] as const;

export interface Filters {
  readonly start: number;
  readonly end: number;
  readonly minViews: bigint;
  readonly minLikes: bigint;
  readonly sort: (typeof sorts)[number];
}

interface RankedVideo {
  readonly id: string;
  readonly created_timestamp: number;
  readonly views: bigint | null;
  readonly likes: bigint | null;
}

export interface Video extends RankedVideo {
  readonly url: string;
  readonly creator: unknown;
  readonly description: unknown;
  readonly created_at: string;
  readonly comments: bigint | null;
  readonly shares: bigint | null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function integer(text: string): bigint | null {
  const decimal = text.trim();
  if (!/^[+-]?\p{Decimal_Number}(?:_?\p{Decimal_Number})*$/u.test(decimal)) return null;

  // Each Unicode decimal digit range starts at zero (adjacent ranges repeat every ten).
  const ascii = decimal.replaceAll(/\p{Decimal_Number}/gu, (digit) => {
    const code = digit.codePointAt(0) ?? 0;
    let first = code;
    while (/\p{Decimal_Number}/u.test(String.fromCodePoint(first - 1))) first -= 1;
    return String((code - first) % 10);
  });
  return BigInt(ascii.replaceAll("_", ""));
}

function metric(value: unknown): bigint | null {
  let result: bigint | null = null;
  if (typeof value === "number" && Number.isFinite(value)) result = BigInt(Math.trunc(value));
  if (typeof value === "bigint") result = value;
  if (typeof value === "boolean") result = value ? 1n : 0n;
  if (typeof value === "string") result = integer(value);
  return result !== null && result < 0n ? 0n : result;
}

export function quote(text: string): string {
  return encodeURIComponent(text).replaceAll(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function utcIso(epochMilliseconds: number): string {
  const seconds = Math.floor(epochMilliseconds / 1000);
  const microseconds = Math.floor((epochMilliseconds - seconds * 1000) * 1000);
  const iso = new Date(seconds * 1000).toISOString().slice(0, -5);
  const fractional = microseconds === 0 ? "" : `.${String(microseconds).padStart(6, "0")}`;
  return `${iso}${fractional}+00:00`;
}

function firstField(record: Record<string, unknown>, first: string, fallback: string): unknown {
  return Object.hasOwn(record, first) ? record[first] : record[fallback];
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

interface Identity {
  readonly id: string;
  readonly creator: unknown;
  readonly timestamp: bigint;
}

function videoIdentity(payload: Record<string, unknown>): Identity | null {
  const rawId = firstField(payload, "id", "aweme_id");
  const id = typeof rawId === "string" || typeof rawId === "number" || typeof rawId === "bigint" ? String(rawId) : "";
  const author = payload["author"];
  if (!/^\p{Decimal_Number}+$/u.test(id) || !isRecord(author) || !Object.hasOwn(payload, "video")) return null;

  const creator = firstField(author, "uniqueId", "unique_id");
  const timestamp = metric(firstField(payload, "createTime", "create_time"));
  if (!truthy(creator) || timestamp === null || timestamp === 0n) return null;
  return { id, creator, timestamp };
}

function videoRecord(payload: Record<string, unknown>, { id, creator, timestamp }: Identity): Video {
  const stats = [payload["stats"], payload["statistics"], {}].find(truthy) ?? {};
  if (!isRecord(stats)) throw new TypeError("invalid video stats");
  const created = Number(timestamp);
  return {
    id,
    url: `https://www.tiktok.com/@${quote(String(creator))}/video/${id}`,
    creator,
    description: Object.hasOwn(payload, "desc") ? payload["desc"] : "",
    created_at: utcIso(created * 1000),
    created_timestamp: created,
    views: metric(firstField(stats, "playCount", "play_count")),
    likes: metric(firstField(stats, "diggCount", "digg_count")),
    comments: metric(firstField(stats, "commentCount", "comment_count")),
    shares: metric(firstField(stats, "shareCount", "share_count")),
  };
}

export function* videos(payload: unknown): Generator<Video, void> {
  if (Array.isArray(payload)) {
    for (const entry of payload) yield* videos(entry);
    return;
  }
  if (!isRecord(payload)) return;

  const identity = videoIdentity(payload);
  if (identity !== null) {
    if (identity.timestamp <= 253402300799n) yield videoRecord(payload, identity);
    return;
  }

  for (const value of Object.values(payload)) yield* videos(value);
}

export function select<T extends RankedVideo>(items: readonly T[], filters: Filters): T[] {
  const { start, end, minViews, minLikes, sort } = filters;
  return items.filter((item) => (
    start <= item.created_timestamp && item.created_timestamp < end
    && (minViews === 0n || (item.views !== null && item.views >= minViews))
    && (minLikes === 0n || (item.likes !== null && item.likes >= minLikes))
  )).sort((left, right) => {
    const a = left[sort] ?? -1n;
    const b = right[sort] ?? -1n;
    if (a < b) return 1;
    if (a > b) return -1;
    if (left.id < right.id) return 1;
    if (left.id > right.id) return -1;
    return 0;
  });
}

export function parsePayload(text: string): unknown {
  // TikTok can send an ID as a JSON integer beyond Number.MAX_SAFE_INTEGER.
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }): unknown => {
    const source = context?.source;
    if (typeof value === "number" && !Number.isSafeInteger(value) && source !== undefined && /^-?\d+$/u.test(source)) {
      return BigInt(source);
    }
    return value;
  });
}

declare global {
  interface JSON {
    rawJSON: (text: string) => object;
  }
}

export function reportJson(value: unknown): string {
  const json = JSON.stringify(value, (_key: string, field: unknown): unknown => (
    typeof field === "bigint" ? JSON.rawJSON(String(field)) : field
  ), 2).replaceAll(/[\u007F-\u{10FFFF}]/gu, (char) => (
    char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")
  ));
  return `${json}\n`;
}
