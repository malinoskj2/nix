import { Vader, parseEmojiLexicon, parseLexicon } from "./vader.ts";

// VADER's lexicon predates most chat and gaming insults, and scores "L" as laughter. These
// entries are on VADER's -4..4 valence scale and override or extend its lexicon.
export const CHAT_LEXICON: Readonly<Record<string, number>> = {
  idiots: -2.3,
  morons: -2.2,
  losers: -2.4,
  trash: -1.9,
  garbage: -1.9,
  stfu: -2.8,
  gtfo: -2.6,
  kys: -3.9,
  kms: -2.5,
  asshole: -2.9,
  assholes: -2.9,
  dipshit: -2.8,
  braindead: -2.6,
  clown: -1.5,
  clowns: -1.5,
  bozo: -1.8,
  toxic: -2.2,
  cringe: -1.5,
  cringey: -1.5,
  cope: -1.2,
  seethe: -1.6,
  incel: -2.4,
  degenerate: -2.2,
  scum: -2.9,
  scumbag: -3.0,
  subhuman: -3.4,
  vermin: -2.8,
  ratio: -1.0,
  l: -1.0,
  // Joined phrases, produced by `joinPhrases` below.
  shut_up: -2.0,
  kill_yourself: -3.9,
  kill_urself: -3.9,
  hang_yourself: -3.9,
  rot_in_hell: -3.4,
  neck_yourself: -3.9,
  go_die: -3.5,
  drop_dead: -3.0,
  nobody_asked: -2.0,
  who_asked: -1.6,
  skill_issue: -1.4,
  touch_grass: -1.5,
  get_lost: -2.0,
  piece_of_shit: -3.5,
  fuck_off: -3.0,
  screw_you: -2.6,
};

// Threats and dismissals stay hostile under negation: VADER would read "why don't you kill
// yourself" as a negated, so positive, "kill yourself".
const UNNEGATABLE = new Set([
  ...Object.keys(CHAT_LEXICON).filter((key) => key.includes("_")),
  "kys",
  "kms",
  "stfu",
  "gtfo",
]);

const PHRASES = Object.keys(CHAT_LEXICON)
  .filter((key) => key.includes("_"))
  .sort((a, b) => b.length - a.length);

const PHRASE_PATTERN = new RegExp(
  `\\b(${PHRASES.map((p) => p.replaceAll("_", "\\s+")).join("|")})\\b`,
  "gi",
);

// Masked and abbreviated spellings that VADER's whitespace tokenizer would miss.
const ALIASES: Readonly<Record<string, string>> = {
  "f*ck": "fuck",
  "f**k": "fuck",
  "f***": "fuck",
  fck: "fuck",
  fk: "fuck",
  "f*cking": "fucking",
  fkn: "fucking",
  fcking: "fucking",
  "sh*t": "shit",
  sht: "shit",
  "b*tch": "bitch",
  "a**hole": "asshole",
  "a$$hole": "asshole",
  "@sshole": "asshole",
  stoopid: "stupid",
};

// "why don't you die" is a suggestion, not a negation, and VADER would flip "die" positive.
// Drop the negator in that construct, and in "why not", before VADER sees it.
const RHETORICAL_WHY =
  /\b(why)\s+(?:don['’]?t|do\s+not|won['’]?t|will\s+not|can['’]?t|cannot|can\s+not|didn['’]?t|did\s+not)\s+(you|u|ya)\b/gi;
const WHY_NOT = /\b(why)\s+not\b/gi;
const SPLIT_SELF = /\b(your|ur)\s+(self|selves)\b/gi;

export function normalizeConstructs(text: string): string {
  return text
    .replace(/’/g, "'")
    .replace(RHETORICAL_WHY, "$1 $2")
    .replace(WHY_NOT, "$1")
    .replace(SPLIT_SELF, "$1$2");
}

function joinPhrases(text: string): string {
  return text.replace(PHRASE_PATTERN, (match) => {
    const joined = match.split(/\s+/).join("_");
    // Keep shouted phrases upper case so VADER's caps emphasis still applies.
    return match === match.toUpperCase() ? joined.toUpperCase() : joined.toLowerCase();
  });
}

export class ChatScorer {
  readonly vader: Vader;

  constructor(vaderLexicon: string, emojiLexicon: string) {
    const lexicon = parseLexicon(vaderLexicon);
    for (const [word, valence] of Object.entries(CHAT_LEXICON)) {
      lexicon.set(word, valence);
    }
    this.vader = new Vader(lexicon, parseEmojiLexicon(emojiLexicon), UNNEGATABLE);
  }

  // Compound sentiment on VADER's scale: -1 (most negative) to 1 (most positive).
  score(text: string): number {
    const cleaned = joinPhrases(normalizeConstructs(this.vader.replaceEmojis(text)));
    const words = this.vader.tokenize(cleaned).map((token) => this.canonical(token));
    return this.vader.compoundOfTokens(words, cleaned);
  }

  private canonical(token: string): string {
    const lower = token.toLowerCase();
    if (this.vader.lexicon.has(lower)) return token;
    const alias = ALIASES[lower];
    if (alias !== undefined) return sameCase(token, alias);
    // Stretched words ("stuuupid", "loooser") fall back to their shortest lexicon spelling.
    if (/(\p{L})\1\1/u.test(lower)) {
      const twice = lower.replace(/(\p{L})\1{2,}/gu, "$1$1");
      if (this.vader.lexicon.has(twice)) return sameCase(token, twice);
      const once = lower.replace(/(\p{L})\1+/gu, "$1");
      if (this.vader.lexicon.has(once)) return sameCase(token, once);
    }
    return token;
  }
}

function sameCase(original: string, replacement: string): string {
  return original === original.toUpperCase() && original !== original.toLowerCase()
    ? replacement.toUpperCase()
    : replacement;
}
