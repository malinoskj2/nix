export type BlockStyle = "notice" | "blur";

export interface Settings {
  block: string[];
  blockStyle: BlockStyle;
  hide: string[];
  hideCutoff: number;
  shield: string[];
  shieldCutoff: number;
}

// Cutoffs are compound scores (-1..1). A message is acted on when it scores strictly below.
// The hide default is lower than the shield default, so for an ID on both lists clearly hostile
// messages are blocked and milder negative ones are only shielded.
export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  block: [],
  blockStyle: "notice",
  hide: [],
  hideCutoff: -0.6,
  shield: [],
  shieldCutoff: -0.3,
});

export const SETTINGS_KEY = "settings";

// The options page shows toxicity, the negated compound score, so a higher number is more
// hostile. Stored cutoffs stay compound scores; a message is acted on when its toxicity is
// strictly above the cutoff's toxicity. The map is its own inverse.
export function toxicity(score: number): number {
  return score === 0 ? 0 : -score;
}

const SNOWFLAKE = /^\d{17,20}$/;

export function isUserId(value: string): boolean {
  return SNOWFLAKE.test(value);
}

// Accepts IDs separated by spaces, commas or newlines, and Discord mentions such as <@123>.
export function parseUserIds(input: string): { ids: string[]; invalid: string[] } {
  const ids: string[] = [];
  const invalid: string[] = [];
  for (const token of input.split(/[\s,;]+/)) {
    if (token === "") continue;
    const id = token.replace(/^<@!?(\d+)>$/, "$1");
    if (isUserId(id)) ids.push(id);
    else invalid.push(token);
  }
  return { ids, invalid };
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string" && isUserId(v)))];
}

function cutoff(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(-1, Math.min(1, value))
    : fallback;
}

export function normalizeSettings(raw: unknown): Settings {
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    block: idList(value["block"]),
    blockStyle: value["blockStyle"] === "blur" ? "blur" : "notice",
    hide: idList(value["hide"]),
    hideCutoff: cutoff(value["hideCutoff"], DEFAULT_SETTINGS.hideCutoff),
    shield: idList(value["shield"]),
    shieldCutoff: cutoff(value["shieldCutoff"], DEFAULT_SETTINGS.shieldCutoff),
  };
}
