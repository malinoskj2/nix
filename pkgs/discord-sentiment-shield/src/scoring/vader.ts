// A TypeScript port of VADER's SentimentIntensityAnalyzer (vaderSentiment 3.3.2, MIT,
// C.J. Hutto). It differs from the Python in one place: `butCheck` weights sentiments by
// position, where the Python's `list.index` lookup reweights the first equal value instead.

const B_INCR = 0.293;
const B_DECR = -0.293;
const C_INCR = 0.733;
const N_SCALAR = -0.74;

const NEGATE = new Set([
  "aint", "arent", "cannot", "cant", "couldnt", "darent", "didnt", "doesnt",
  "ain't", "aren't", "can't", "couldn't", "daren't", "didn't", "doesn't",
  "dont", "hadnt", "hasnt", "havent", "isnt", "mightnt", "mustnt", "neither",
  "don't", "hadn't", "hasn't", "haven't", "isn't", "mightn't", "mustn't",
  "neednt", "needn't", "never", "none", "nope", "nor", "not", "nothing", "nowhere",
  "oughtnt", "shant", "shouldnt", "uhuh", "wasnt", "werent",
  "oughtn't", "shan't", "shouldn't", "uh-uh", "wasn't", "weren't",
  "without", "wont", "wouldnt", "won't", "wouldn't", "rarely", "seldom", "despite",
]);

const BOOSTERS: Record<string, number> = {};
for (const word of [
  "absolutely", "amazingly", "awfully", "completely", "considerable", "considerably",
  "decidedly", "deeply", "effing", "enormous", "enormously", "entirely", "especially",
  "exceptional", "exceptionally", "extreme", "extremely", "fabulously", "flipping", "flippin",
  "frackin", "fracking", "fricking", "frickin", "frigging", "friggin", "fully", "fuckin",
  "fucking", "fuggin", "fugging", "greatly", "hella", "highly", "hugely", "incredible",
  "incredibly", "intensely", "major", "majorly", "more", "most", "particularly", "purely",
  "quite", "really", "remarkably", "so", "substantially", "thoroughly", "total", "totally",
  "tremendous", "tremendously", "uber", "unbelievably", "unusually", "utter", "utterly", "very",
]) {
  BOOSTERS[word] = B_INCR;
}
for (const word of [
  "almost", "barely", "hardly", "just enough", "kind of", "kinda", "kindof", "kind-of", "less",
  "little", "marginal", "marginally", "occasional", "occasionally", "partly", "scarce",
  "scarcely", "slight", "slightly", "somewhat", "sort of", "sorta", "sortof", "sort-of",
]) {
  BOOSTERS[word] = B_DECR;
}

const SPECIAL_CASES: Record<string, number> = {
  "the shit": 3,
  "the bomb": 3,
  "bad ass": 1.5,
  badass: 1.5,
  "bus stop": 0.0,
  "yeah right": -2,
  "kiss of death": -1.5,
  "to die for": 3,
  "beating heart": 3.1,
  "broken heart": -2.9,
};

const PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

export type Lexicon = ReadonlyMap<string, number>;

// Breaks are token indices a clause ends after: `breaks` bound only the clause-bound words,
// `hardBreaks` every word. Flipped tokens are negated as if a negator stood right before them;
// fixed tokens are never negated, by "no" or "least" either, though caps and boosters apply.
export interface TokenContext {
  breaks?: ReadonlySet<number>;
  hardBreaks?: ReadonlySet<number>;
  flip?: ReadonlySet<number>;
  fixed?: ReadonlySet<number>;
}

export function parseLexicon(text: string): Map<string, number> {
  const lexicon = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [word, measure] = line.trim().split("\t");
    if (word && measure !== undefined) {
      lexicon.set(word, Number.parseFloat(measure));
    }
  }
  return lexicon;
}

export function parseEmojiLexicon(text: string): Map<string, string> {
  const emojis = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [emoji, description] = line.replace(/\r$/, "").split("\t");
    if (emoji && description) {
      emojis.set(emoji, description);
    }
  }
  return emojis;
}

// Python's str.isupper: at least one cased character and no lowercase ones.
function isUpper(word: string): boolean {
  return word !== word.toLowerCase() && word === word.toUpperCase();
}

function has<T>(record: Record<string, T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function stripPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && PUNCTUATION.includes(token[start]!)) start++;
  while (end > start && PUNCTUATION.includes(token[end - 1]!)) end--;
  const stripped = token.slice(start, end);
  return stripped.length <= 2 ? token : stripped;
}

function normalize(score: number, alpha = 15): number {
  const norm = score / Math.sqrt(score * score + alpha);
  return Math.max(-1, Math.min(1, norm));
}

export function negatedWord(word: string): boolean {
  const lower = word.toLowerCase();
  return NEGATE.has(lower) || lower.includes("n't");
}

function scalarIncDec(word: string, valence: number, isCapDiff: boolean): number {
  const lower = word.toLowerCase();
  if (!has(BOOSTERS, lower)) return 0;
  let scalar = BOOSTERS[lower]!;
  if (valence < 0) scalar *= -1;
  if (isUpper(word) && isCapDiff) {
    scalar += valence > 0 ? C_INCR : -C_INCR;
  }
  return scalar;
}

function allcapDifferential(words: readonly string[]): boolean {
  const allcaps = words.filter(isUpper).length;
  const diff = words.length - allcaps;
  return diff > 0 && diff < words.length;
}

export class Vader {
  readonly lexicon: Lexicon;
  readonly emojis: ReadonlyMap<string, string>;
  // Words that negations, boosters, "no" and "least" reach only from inside their own clause.
  readonly clauseBound: ReadonlySet<string>;

  constructor(
    lexicon: Lexicon,
    emojis: ReadonlyMap<string, string>,
    clauseBound: ReadonlySet<string> = new Set(),
  ) {
    this.lexicon = lexicon;
    this.emojis = emojis;
    this.clauseBound = clauseBound;
  }

  replaceEmojis(text: string): string {
    let out = "";
    let prevSpace = true;
    for (const chr of text) {
      const description = this.emojis.get(chr);
      if (description !== undefined) {
        if (!prevSpace) out += " ";
        out += description;
        prevSpace = false;
      } else {
        out += chr;
        prevSpace = chr === " ";
      }
    }
    return out.trim();
  }

  tokenize(text: string): string[] {
    return text
      .split(/\s+/)
      .filter((token) => token.length > 0)
      .map(stripPunctuation);
  }

  compound(text: string): number {
    const cleaned = this.replaceEmojis(text);
    return this.compoundOfTokens(this.tokenize(cleaned), cleaned);
  }

  compoundOfTokens(words: readonly string[], text: string, context: TokenContext = {}): number {
    const isCapDiff = allcapDifferential(words);
    let sentiments: number[] = [];
    for (let i = 0; i < words.length; i++) {
      const lower = words[i]!.toLowerCase();
      if (has(BOOSTERS, lower)) {
        sentiments.push(0);
        continue;
      }
      if (i < words.length - 1 && lower === "kind" && words[i + 1]!.toLowerCase() === "of") {
        sentiments.push(0);
        continue;
      }
      if (context.fixed?.has(i)) {
        sentiments.push(this.fixedValence(words, i, isCapDiff));
        continue;
      }
      const bound = this.clauseBound.has(lower) ? context.breaks : context.hardBreaks;
      const valence = this.clauseValence(words, i, isCapDiff, bound);
      sentiments.push(context.flip?.has(i) ? valence * N_SCALAR : valence);
    }
    sentiments = butCheck(words, sentiments);
    return this.scoreValence(sentiments, text);
  }

  private clauseValence(
    words: readonly string[],
    i: number,
    isCapDiff: boolean,
    breaks: ReadonlySet<number> | undefined,
  ): number {
    if (breaks !== undefined) {
      let start = i;
      while (start > 0 && !breaks.has(start - 1)) start--;
      if (start > 0) return this.valence(words.slice(start), i - start, isCapDiff);
    }
    return this.valence(words, i, isCapDiff);
  }

  private valence(words: readonly string[], i: number, isCapDiff: boolean): number {
    const item = words[i]!;
    const lower = item.toLowerCase();
    const base = this.lexicon.get(lower);
    if (base === undefined) return 0;
    const lowerAt = (j: number) => words[j]!.toLowerCase();
    let valence = base;
    if (lower === "no" && i !== words.length - 1 && this.lexicon.has(lowerAt(i + 1))) {
      valence = 0;
    }
    if (
      (i > 0 && lowerAt(i - 1) === "no") ||
      (i > 1 && lowerAt(i - 2) === "no") ||
      (i > 2 && lowerAt(i - 3) === "no" && ["or", "nor"].includes(lowerAt(i - 1)))
    ) {
      valence = base * N_SCALAR;
    }
    if (isUpper(item) && isCapDiff) {
      valence += valence > 0 ? C_INCR : -C_INCR;
    }
    for (let startI = 0; startI < 3; startI++) {
      if (i > startI && !this.lexicon.has(lowerAt(i - (startI + 1)))) {
        let s = scalarIncDec(words[i - (startI + 1)]!, valence, isCapDiff);
        if (startI === 1 && s !== 0) s *= 0.95;
        if (startI === 2 && s !== 0) s *= 0.9;
        valence += s;
        valence = negationCheck(valence, words, startI, i);
        if (startI === 2) valence = specialIdiomsCheck(valence, words, i);
      }
    }
    return this.leastCheck(valence, words, i);
  }

  private fixedValence(words: readonly string[], i: number, isCapDiff: boolean): number {
    let valence = this.lexicon.get(words[i]!.toLowerCase()) ?? 0;
    if (valence === 0) return 0;
    if (isUpper(words[i]!) && isCapDiff) {
      valence += valence > 0 ? C_INCR : -C_INCR;
    }
    for (let startI = 0; startI < 3; startI++) {
      const j = i - (startI + 1);
      if (j >= 0 && !this.lexicon.has(words[j]!.toLowerCase())) {
        const s = scalarIncDec(words[j]!, valence, isCapDiff);
        valence += startI === 1 ? s * 0.95 : startI === 2 ? s * 0.9 : s;
      }
    }
    return valence;
  }

  private leastCheck(valence: number, words: readonly string[], i: number): number {
    const lowerAt = (j: number) => words[j]!.toLowerCase();
    if (i > 1 && !this.lexicon.has(lowerAt(i - 1)) && lowerAt(i - 1) === "least") {
      if (lowerAt(i - 2) !== "at" && lowerAt(i - 2) !== "very") return valence * N_SCALAR;
    } else if (i > 0 && !this.lexicon.has(lowerAt(i - 1)) && lowerAt(i - 1) === "least") {
      return valence * N_SCALAR;
    }
    return valence;
  }

  private scoreValence(sentiments: readonly number[], text: string): number {
    if (sentiments.length === 0) return 0;
    let sum = sentiments.reduce((a, b) => a + b, 0);
    const amplifier = punctuationEmphasis(text);
    if (sum > 0) sum += amplifier;
    else if (sum < 0) sum -= amplifier;
    return Math.round(normalize(sum) * 10000) / 10000;
  }
}

function butCheck(words: readonly string[], sentiments: number[]): number[] {
  const bi = words.findIndex((w) => w.toLowerCase() === "but");
  if (bi < 0) return sentiments;
  return sentiments.map((s, si) => (si < bi ? s * 0.5 : si > bi ? s * 1.5 : s));
}

function negationCheck(
  valence: number,
  words: readonly string[],
  startI: number,
  i: number,
): number {
  const lowerAt = (j: number) => words[j]!.toLowerCase();
  if (startI === 0) {
    if (negatedWord(words[i - 1]!)) return valence * N_SCALAR;
  } else if (startI === 1) {
    if (lowerAt(i - 2) === "never" && (lowerAt(i - 1) === "so" || lowerAt(i - 1) === "this")) {
      return valence * 1.25;
    }
    if (lowerAt(i - 2) === "without" && lowerAt(i - 1) === "doubt") return valence;
    if (negatedWord(words[i - 2]!)) return valence * N_SCALAR;
  } else if (startI === 2) {
    if (
      (lowerAt(i - 3) === "never" && (lowerAt(i - 2) === "so" || lowerAt(i - 2) === "this")) ||
      lowerAt(i - 1) === "so" ||
      lowerAt(i - 1) === "this"
    ) {
      return valence * 1.25;
    }
    if (lowerAt(i - 3) === "without" && (lowerAt(i - 2) === "doubt" || lowerAt(i - 1) === "doubt")) {
      return valence;
    }
    if (negatedWord(words[i - 3]!)) return valence * N_SCALAR;
  }
  return valence;
}

function specialIdiomsCheck(valence: number, words: readonly string[], i: number): number {
  const w = words.map((word) => word.toLowerCase());
  // Python's negative indices wrap around; i >= 3 whenever this runs.
  const at = (j: number) => w[j]!;
  const sequences = [
    `${at(i - 1)} ${at(i)}`,
    `${at(i - 2)} ${at(i - 1)} ${at(i)}`,
    `${at(i - 2)} ${at(i - 1)}`,
    `${at(i - 3)} ${at(i - 2)} ${at(i - 1)}`,
    `${at(i - 3)} ${at(i - 2)}`,
  ];
  for (const seq of sequences) {
    if (has(SPECIAL_CASES, seq)) {
      valence = SPECIAL_CASES[seq]!;
      break;
    }
  }
  if (w.length - 1 > i) {
    const zeroOne = `${at(i)} ${at(i + 1)}`;
    if (has(SPECIAL_CASES, zeroOne)) valence = SPECIAL_CASES[zeroOne]!;
  }
  if (w.length - 1 > i + 1) {
    const zeroOneTwo = `${at(i)} ${at(i + 1)} ${at(i + 2)}`;
    if (has(SPECIAL_CASES, zeroOneTwo)) valence = SPECIAL_CASES[zeroOneTwo]!;
  }
  for (const nGram of [sequences[3]!, sequences[4]!, sequences[2]!]) {
    if (has(BOOSTERS, nGram)) valence += BOOSTERS[nGram]!;
  }
  return valence;
}

function punctuationEmphasis(text: string): number {
  const ep = Math.min(4, (text.match(/!/g) ?? []).length) * 0.292;
  const qmCount = (text.match(/\?/g) ?? []).length;
  const qm = qmCount > 3 ? 0.96 : qmCount > 1 ? qmCount * 0.18 : 0;
  return ep + qm;
}
