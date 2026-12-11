import type { Settings } from "./settings.ts";

export type Verdict =
  | { action: "none" }
  | { action: "block"; list: "block" | "hide" }
  | { action: "shield"; list: "block" | "shield" };

const NONE: Verdict = { action: "none" };

// Precedence: Block, then Hide below its cutoff, then Shield below its cutoff. Block shows
// either the blocked notice or Shield's blur, as its style says. A null score means the text
// couldn't be read, which only Block (which ignores sentiment) acts on.
export function decide(settings: Settings, authorId: string | null, score: number | null): Verdict {
  if (authorId === null) return NONE;
  if (settings.block.includes(authorId)) {
    return settings.blockStyle === "blur"
      ? { action: "shield", list: "block" }
      : { action: "block", list: "block" };
  }
  if (score === null) return NONE;
  if (settings.hide.includes(authorId) && score < settings.hideCutoff) {
    return { action: "block", list: "hide" };
  }
  if (settings.shield.includes(authorId) && score < settings.shieldCutoff) {
    return { action: "shield", list: "shield" };
  }
  return NONE;
}
