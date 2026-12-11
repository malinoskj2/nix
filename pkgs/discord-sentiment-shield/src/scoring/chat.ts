import { Vader, negatedWord, parseEmojiLexicon, parseLexicon } from "./vader.ts";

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
  hope_you_die: -3.4,
  hope_u_die: -3.4,
  drop_dead: -3.0,
  nobody_asked: -2.0,
  who_asked: -1.6,
  skill_issue: -1.4,
  touch_grass: -1.5,
  get_lost: -2.0,
  piece_of_shit: -3.5,
  fuck_off: -3.0,
  screw_you: -2.6,
  better_without_you: -2.6,
  better_off_without_you: -2.6,
  better_without_u: -2.6,
};

// Words that are insults only when aimed at someone, and ordinary words otherwise: "you're
// trash" against "I took out the trash", "ratio" against "the aspect ratio".
const TARGETED = new Set([
  "trash", "garbage", "clown", "clowns", "cope", "seethe", "cringe", "cringey", "ratio", "l",
  "toxic", "suck", "sucks", "die", "dies", "died", "dying", "dead",
]);

// Killing is a threat only when its object is a person, or someone's: "kill all of you",
// "kill your family", against "kill the process".
const KILL = new Set(["kill", "kills", "killed", "killing"]);
const KILL_OBJECTS = new Set([
  "you", "u", "ya", "yourself", "urself", "yourselves", "yall", "y'all", "him", "her", "them",
  "themselves", "himself", "herself", "everyone", "everybody", "somebody", "someone", "your",
  "ur", "yo", "his", "their",
]);
const KILL_QUANTIFIERS = new Set(["all", "of", "every", "each", "one", "both", "u", "you"]);

// Death wishes and threats: no negation may soften them, except a plain prohibition, as in
// "please don't kys". "I'm not telling you to kys" is still telling.
const DEATH = new Set([
  "kys", "kms", "kill_yourself", "kill_urself", "hang_yourself", "neck_yourself", "go_die",
  "hope_you_die", "hope_u_die", "drop_dead", "rot_in_hell", "die", "dies", "died", "dying", "dead",
  ...KILL,
]);
const PROHIBITORS = new Set(["don't", "dont", "never"]);
const PROHIBITION_LEAD = new Set(["please", "pls", "plz", "just", "so", "hey", "bro", "dude", "man"]);

// People an insult can sit next to: "garbage player", "clown team".
const PERSON_NOUNS = new Set([
  "player", "players", "team", "teams", "teammate", "teammates", "kid", "kids", "guy", "guys",
  "dude", "mod", "mods", "admin", "admins", "person", "people", "human", "noob", "noobs",
  "streamer", "squad", "jungler", "healer", "support", "tank", "duo",
]);

const SECOND_PERSON = new Set([
  "you", "u", "ur", "ure", "your", "you're", "youre", "yours", "yourself", "urself", "yourselves",
  "ya", "yall", "y'all", "you've", "you'll", "you'd", "thou",
]);

const DETERMINERS = new Set([
  "the", "this", "that", "these", "those", "my", "our", "his", "her", "their", "its",
]);

// What may stand around an insult that makes up a whole clause on its own, as in "absolute
// clown", "just die already" or "L + ratio".
const BARE_CLAUSE_WORDS = new Set([
  "a", "an", "absolute", "absolutely", "total", "totally", "complete", "completely", "such", "so",
  "what", "why", "just", "please", "pure", "utter", "utterly", "actual", "actually", "literal",
  "literally", "fucking", "fking", "effing", "big", "huge", "and", "go", "already", "slowly", "now",
  "rn", "tho", "pls", "plz", "bro", "dude",
  "man", "honestly", "tbh", "ngl", "fr", "af", "imo", "lol", "lmao", "lmfao", "haha", "_",
]);

const LAUGHTER = new Set([
  "lol", "lool", "lolol", "lmao", "lmfao", "lmaoo", "rofl", "haha", "hahaha", "hah", "hehe",
  "xd", "kek", "lul",
]);

// Insults that make a message aimed at someone even without a "you". Laughter then mocks.
const INSULTS = new Set([
  ...Object.keys(CHAT_LEXICON),
  "idiot", "loser", "moron", "dumb", "dumbass", "stupid", "pathetic", "bitch", "jerk", "fool",
  "ugly", "worthless", "useless", "disgusting", "failure",
]);

// Negators that cover the rest of their clause through a verb of saying or thinking, as in
// "I'm not telling you to shut up" or "I don't think you're stupid", and "nobody" with any of
// the verbs below, as in "nobody cares about you" or "nobody thinks you're an idiot".
const REPORTING_VERBS = new Set([
  "think", "thinks", "thought", "believe", "believes", "say", "says", "saying", "said", "tell",
  "tells", "telling", "told", "ask", "asks", "asking", "asked", "call", "calls", "calling",
  "called", "mean", "meant", "want", "wants", "wanted",
]);
const NOBODY_VERBS = new Set([
  ...REPORTING_VERBS,
  "care", "cares", "cared", "like", "likes", "liked", "love", "loves", "loved", "needs",
]);
// A scoped negation ends at a conjunction or a new imperative, and before a second subject.
const SCOPE_ENDS = new Set([
  "so", "and", "just", "go", "if", "because", "cause", "cuz", "bc", "then", "or",
]);
const IMPERATIVES = new Set([
  "stfu", "gtfo", "shut_up", "fuck_off", "get_lost", "screw_you", "touch_grass", "go_die", "kys",
  "drop_dead", "kill_yourself", "kill_urself", "hang_yourself", "neck_yourself",
]);
const SCOPE_SUBJECTS = new Set([
  "i", "i'm", "im", "we", "we're", "you", "u", "you're", "youre", "ur", "they", "they're", "he",
  "she", "it", "anyone", "anybody", "everyone", "nobody", "the", "world",
]);
const SCOPE_ADVERBS = new Set([
  "even", "ever", "really", "actually", "just", "gonna", "here", "else", "would", "will",
  "should", "could", "can",
]);

// "who asked for pizza" is a question, not a dismissal.
const CLAUSE_FINAL = new Set(["nobody_asked", "who_asked"]);
const CONTINUES_QUESTION =
  /^\s+(?:me|us|for|about|to|if|whether|the|a|an|my|our|him|her|them|what|when|where|how|why|that|this|anyone|anybody)\b/i;

const PLACEHOLDER = "_";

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
const NO_ONE = /\bno[\s-]?one\b/gi;
const IDIOMS = /\bshut\s+up\s+and\s+take\s+my\s+money\b/gi;
const LAUGHING_EMOJI = /[😂🤣😹]/gu;

export function normalizeConstructs(text: string): string {
  return text
    .replace(/’/g, "'")
    .replace(RHETORICAL_WHY, "$1 $2")
    .replace(WHY_NOT, "$1")
    .replace(SPLIT_SELF, "$1$2")
    .replace(NO_ONE, "nobody")
    .replace(IDIOMS, "");
}

function joinPhrases(text: string): string {
  return text.replace(PHRASE_PATTERN, (match: string, _phrase: string, offset: number) => {
    const joined = match.split(/\s+/).join("_");
    const rest = text.slice(offset + match.length);
    if (CLAUSE_FINAL.has(joined.toLowerCase()) && CONTINUES_QUESTION.test(rest)) return match;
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
    this.vader = new Vader(lexicon, parseEmojiLexicon(emojiLexicon));
  }

  // Compound sentiment on VADER's scale: -1 (most negative) to 1 (most positive).
  score(text: string): number {
    const cleaned = joinPhrases(
      normalizeConstructs(this.vader.replaceEmojis(text.replace(LAUGHING_EMOJI, " lol "))),
    );
    const raw = cleaned.split(/\s+/).filter((token) => token.length > 0);
    const breaks = clauseBreaks(raw);
    const words = this.vader.tokenize(cleaned).map((token) => this.canonical(token));
    const lower = words.map((word) => word.toLowerCase());
    const aimed = words.map((_, i) => this.aimed(lower, i, breaks));
    const kept = words.map((word, i) => (aimed[i] ? word : PLACEHOLDER));
    const keptLower = kept.map((word) => word.toLowerCase());
    // A forbidden death wish ("please don't kys") is neutral: flipping it positive would
    // outweigh whatever hostile clause follows.
    const negation = negationBreaks(raw, breaks);
    keptLower.forEach((word, i) => {
      if (DEATH.has(word) && prohibited(keptLower, i, breaks)) {
        kept[i] = PLACEHOLDER;
        // The prohibition ends at the word it forbids: "don't kys suffer".
        negation.add(i);
      }
    });
    const fixed = new Set(keptLower.flatMap((word, i) => (DEATH.has(word) ? [i] : [])));
    const flip = this.scopedNegations(keptLower, breaks);
    for (const i of fixed) flip.delete(i);
    const context = { breaks: negation, flip, fixed };
    const score = this.vader.compoundOfTokens(kept, cleaned, context);

    // Laughter after an insult mocks rather than softens it.
    const laughs = lower.some((word) => LAUGHTER.has(word));
    const atSomeone = lower.some(
      (word, i) => SECOND_PERSON.has(word) || (INSULTS.has(word) && aimed[i]),
    );
    if (!laughs || !atSomeone) return score;
    const unlaughing = kept.map((word) => (LAUGHTER.has(word.toLowerCase()) ? PLACEHOLDER : word));
    const mocking = this.vader.compoundOfTokens(unlaughing, cleaned, context);
    return mocking < 0 ? Math.min(score, mocking) : score;
  }

  private aimed(lower: readonly string[], i: number, breaks: ReadonlySet<number>): boolean {
    const word = lower[i]!;
    const start = clauseStart(breaks, i);
    const end = clauseEnd(breaks, i, lower.length);
    if (KILL.has(word)) {
      const after = lower.slice(i + 1, end + 1);
      const object = after.findIndex((w) => !KILL_QUANTIFIERS.has(w));
      const next = object < 0 ? after.at(-1) : after[object];
      return next !== undefined && KILL_OBJECTS.has(next);
    }
    if (!TARGETED.has(word)) return true;
    if (PERSON_NOUNS.has(lower[i + 1] ?? "") && i < end) return true;
    if (lower.slice(Math.max(start, i - 2), i).some((w) => DETERMINERS.has(w))) return false;
    if (lower.slice(start, i).some((w) => SECOND_PERSON.has(w))) return true;
    const bare = (w: string) =>
      BARE_CLAUSE_WORDS.has(w) || !/\p{L}/u.test(w) || (this.vader.lexicon.get(w) ?? 0) < 0;
    return lower.slice(start, i).every(bare) && lower.slice(i + 1, end + 1).every(bare);
  }

  private scopedNegations(lower: readonly string[], breaks: ReadonlySet<number>): Set<number> {
    const flip = new Set<number>();
    for (let i = 0; i < lower.length; i++) {
      const head = lower[i]!;
      const nobody = head === "nobody";
      if (!nobody && !negatedWord(head)) continue;
      const verbs = nobody ? NOBODY_VERBS : REPORTING_VERBS;
      let verb = i + 1;
      if (verb < lower.length && SCOPE_ADVERBS.has(lower[verb]!) && !breaks.has(i)) verb++;
      if (verb >= lower.length || !verbs.has(lower[verb]!) || clauseStart(breaks, verb) > i) continue;
      const end = scopeEnd(lower, verb, clauseEnd(breaks, verb, lower.length));
      for (let j = verb; j <= end; j++) {
        // VADER negates what sits within three words of a negator itself.
        const near = lower.slice(Math.max(clauseStart(breaks, j), j - 3), j);
        if (!near.some(negatedWord)) flip.add(j);
      }
    }
    return flip;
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

// A clause ends after a token that ends in punctuation, and before and after a "but".
function clauseBreaks(raw: readonly string[]): Set<number> {
  const breaks = new Set<number>();
  raw.forEach((token, i) => {
    if (/[,.;:!?]$/.test(token) || token.toLowerCase() === "but") breaks.add(i);
    if (raw[i + 1]?.toLowerCase() === "but") breaks.add(i);
  });
  return breaks;
}

// In "don't kys yet, suffer first" the "don't" belongs to its own clause, which also ends
// before a conjunction or a new imperative.
function negationBreaks(raw: readonly string[], breaks: ReadonlySet<number>): Set<number> {
  const negation = new Set(breaks);
  raw.forEach((token, i) => {
    const next = raw[i + 1]?.toLowerCase();
    // VADER's "not so smart" is one negation.
    if (next !== undefined && next !== "so" && SCOPE_ENDS.has(next)) negation.add(i);
  });
  return negation;
}

function clauseStart(breaks: ReadonlySet<number>, i: number): number {
  let start = i;
  while (start > 0 && !breaks.has(start - 1)) start--;
  return start;
}

function clauseEnd(breaks: ReadonlySet<number>, i: number, length: number): number {
  let end = i;
  while (end < length - 1 && !breaks.has(end)) end++;
  return end;
}

// The last token a negation's scope covers: up to a conjunction, a new imperative such as
// "stfu" (not "to stfu"), or a second subject after the verb.
function scopeEnd(lower: readonly string[], verb: number, clauseLast: number): number {
  let subjects = 0;
  for (let j = verb + 1; j <= clauseLast; j++) {
    const word = lower[j]!;
    if (SCOPE_ENDS.has(word)) return j - 1;
    if (IMPERATIVES.has(word) && lower[j - 1] !== "to") return j - 1;
    if (SCOPE_SUBJECTS.has(word) && ++subjects === 2) return j - 1;
  }
  return clauseLast;
}

// "don't kys", "please don't kill yourself": a prohibition opening its clause.
function prohibited(lower: readonly string[], i: number, breaks: ReadonlySet<number>): boolean {
  const start = clauseStart(breaks, i);
  const negator = i - 1;
  if (negator < start || !PROHIBITORS.has(lower[negator]!)) return false;
  return lower.slice(start, negator).every((word) => PROHIBITION_LEAD.has(word));
}
