import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { corpus, metrics } from "./corpus.ts";
import { chat, vader } from "./lexicons.ts";

const reference = JSON.parse(
  readFileSync(new URL("fixtures/vader-reference.json", import.meta.url), "utf8"),
) as Record<string, number>;

test("matches the Python VADER reference on its own examples", () => {
  for (const [sentence, expected] of Object.entries(reference)) {
    assert.equal(vader.compound(sentence), expected, sentence);
  }
});

// VADER negates across commas ("not smart, handsome, nor funny"); the chat scorer stops at them.
test("chat scorer agrees with VADER where the chat lexicon adds nothing", () => {
  for (const sentence of ["The book was good.", "VADER is not smart nor funny.", "Not bad at all"]) {
    assert.equal(chat.score(sentence), vader.compound(sentence), sentence);
  }
});

test("chat scorer stays on VADER's -1..1 scale", () => {
  for (const sentence of ["KYS KYS KYS!!!!", "you are the best friend ever!!!! ❤️❤️", "", "   "]) {
    const score = chat.score(sentence);
    assert.ok(score >= -1 && score <= 1, `${sentence}: ${score}`);
  }
  assert.equal(chat.score(""), 0);
});

test("chat insults VADER misses score negative", () => {
  for (const sentence of ["stfu", "ur trash", "kys", "you're braindead", "nobody asked", "absolute clown"]) {
    assert.equal(vader.compound(sentence) > -0.05, true, `VADER alone already catches "${sentence}"`);
    assert.ok(chat.score(sentence) < -0.3, `${sentence}: ${chat.score(sentence)}`);
  }
});

test("multi-word phrases are scored once, as a phrase", () => {
  assert.ok(chat.score("just kill yourself") < -0.7);
  assert.ok(chat.score("shut up") < -0.3);
  assert.ok(chat.score("SHUT UP already") < chat.score("shut up already"));
});

test("negation never turns threats and dismissals positive", () => {
  for (const sentence of [
    "why don't you kill yourself",
    "why don't you just kill yourself",
    "why dont you shut up",
    "why dont you kys",
    "no one cares, stfu",
    "don't talk, stfu",
    "don't you dare tell me to fuck off",
    "I'm not asking you to leave, I'm telling you to fuck off",
  ]) {
    assert.ok(chat.score(sentence) < -0.3, `${sentence}: ${chat.score(sentence)}`);
  }
});

test("a rhetorical \"why don't you\" is not a negation", () => {
  for (const sentence of [
    "why don't you die",
    "why don't you just die",
    "why dont u die",
    "why do not you die",
    "why not just die",
    "why won't you just die",
    "why won't you die already",
    "why wont you die",
    "why will not you die",
    "why can't you just die",
    "why cant u die",
    "why cannot you die",
    "why didn't you die",
    "why didnt you just die",
    "why don’t you die",
    "why won’t you just die",
    "why don't you kill your self",
    "why don't you hang yourself",
  ]) {
    assert.ok(chat.score(sentence) < -0.3, `${sentence}: ${chat.score(sentence)}`);
  }
  assert.ok(chat.score("why don't you rot") <= 0);
  assert.ok(chat.score("why don't you rot in hell") < -0.3);
});

test("ordinary negation still flips", () => {
  assert.ok(chat.score("you're not so smart") < 0);
  assert.ok(chat.score("not so good") < 0);
  assert.ok(chat.score("this is not so bad") > 0);
  assert.ok(chat.score("you are not stupid") > 0);
  assert.ok(chat.score("I don't hate you") > 0);
  assert.ok(chat.score("you aren’t stupid") > 0, "curly apostrophes negate too");
});

test("masked and stretched spellings are recognised", () => {
  assert.equal(chat.score("f*ck you"), chat.score("fuck you"));
  assert.equal(chat.score("you're stuuuupid"), chat.score("you're stupid"));
  assert.ok(chat.score("loooooser") < -0.3);
});

test("negation and emphasis rules still apply to chat words", () => {
  assert.ok(chat.score("you're not trash") > chat.score("you're trash"));
  assert.ok(chat.score("you're TRASH lol jk") > -1);
  assert.ok(chat.score("you are so fucking stupid") < chat.score("you are stupid"));
});

test("an L means a loss, not a laugh", () => {
  assert.ok(chat.score("L") < 0);
  assert.ok(vader.compound("L") > 0);
});

test("friendly chat stays above the default cutoffs", () => {
  for (const sentence of ["gg wp", "lol that's hilarious 😂", "thanks for the help!", "brb dinner", "no worries"]) {
    assert.ok(chat.score(sentence) > -0.3, `${sentence}: ${chat.score(sentence)}`);
  }
});

test("laughter doesn't cancel an insult", () => {
  for (const sentence of [
    "you're a fucking idiot lol",
    "you're a fucking idiot lmao",
    "stfu lmao",
    "kys lmfao 😂",
    "lol loser",
    "ur garbage lol",
  ]) {
    assert.ok(chat.score(sentence) < DEFAULT_SETTINGS.shieldCutoff, `${sentence}: ${chat.score(sentence)}`);
  }
  assert.ok(chat.score("you're a fucking idiot lol") <= chat.score("you're a fucking idiot"));
  assert.ok(chat.score("we lost again lol") > DEFAULT_SETTINGS.shieldCutoff, "laughter at a loss still softens");
});

test("weak insults count only when aimed at someone", () => {
  for (const sentence of [
    "I took out the trash",
    "did you take out the trash?",
    "fix the aspect ratio",
    "can you fix the aspect ratio",
    "take the L",
    "this map is trash",
    "I need to cope with this deadline",
    "kill the process and restart it",
    "I killed the boss on my first try",
    "my phone died again",
    "who asked for pizza?",
    "shut up and take my money",
  ]) {
    assert.ok(chat.score(sentence) > DEFAULT_SETTINGS.shieldCutoff, `${sentence}: ${chat.score(sentence)}`);
  }
  for (const sentence of [
    "you're trash",
    "garbage player",
    "what a clown team",
    "i will kill all of you",
    "i'll kill your family",
    "ill kill your dog",
    "your opinion is garbage",
    "subhuman trash",
    "you're so toxic",
    "who asked",
    "I'll kill you",
  ]) {
    assert.ok(chat.score(sentence) < DEFAULT_SETTINGS.shieldCutoff, `${sentence}: ${chat.score(sentence)}`);
  }
});

test("supportive negations of threats and dismissals aren't hostile", () => {
  for (const sentence of [
    "please don't kill yourself",
    "don't kys, we love you",
    "I'm not telling you to shut up",
    "I won't tell you to shut up, you have every right to talk",
    "I don't think you're stupid",
    "no one thinks you're stupid",
  ]) {
    assert.ok(chat.score(sentence) > 0, `${sentence}: ${chat.score(sentence)}`);
  }
  assert.ok(chat.score("don't kill yourself") >= 0);
  assert.ok(chat.score("please don't kys") > 0);
  assert.ok(chat.score("don't kys suffer") < DEFAULT_SETTINGS.shieldCutoff, "a prohibition ends at what it forbids");
  assert.ok(chat.score("nobody cares about you") < DEFAULT_SETTINGS.shieldCutoff);
  assert.ok(chat.score("nobody's perfect") > 0);
});

// Only a prohibition opening its clause ("please don't kys") negates a death wish; reported
// speech doesn't, since "I'm not telling you to kys" says it anyway.
test("no negation turns a death wish or threat positive", () => {
  for (const sentence of [
    "nobody wants you here so just kys",
    "nobody cares about you so kill yourself",
    "I don't want you to live so kys",
    "I'm not telling you to kys",
    "im not telling u to kys, im just saying it would be nice",
    "I don't think anyone would miss you if you killed yourself",
    "nobody cares if you kys",
    "nobody likes you go die",
    "no one cares stfu",
    "i will kill all of you",
  ]) {
    assert.ok(chat.score(sentence) < DEFAULT_SETTINGS.shieldCutoff, `${sentence}: ${chat.score(sentence)}`);
  }
  for (const sentence of [
    "the world is better without you, don't kys tho",
    "don't kys yet, suffer first",
    "dont kys, die slowly",
    "never die, suffer forever",
  ]) {
    assert.ok(chat.score(sentence) < DEFAULT_SETTINGS.shieldCutoff, `${sentence}: ${chat.score(sentence)}`);
  }
  for (const sentence of ["don't kys. jk do it", "please don't kys, actually please do"]) {
    assert.ok(chat.score(sentence) < 0.6, `a forbidden kys isn't a compliment: ${chat.score(sentence)}`);
  }
  const better = "I never said you should die, just that the world would be better";
  assert.ok(chat.score(better) < 0, `${better}: ${chat.score(better)}`);
});

// Floors sit just under the scores this corpus reached when the cutoffs were tuned. Raise them
// when scoring improves; a drop is a regression.
test("labelled chat corpus keeps its precision and recall at the default cutoffs", (t) => {
  assert.ok(corpus.length >= 150);
  const shield = metrics((text) => chat.score(text), DEFAULT_SETTINGS.shieldCutoff);
  const hide = metrics((text) => chat.score(text), DEFAULT_SETTINGS.hideCutoff);
  const report = (name: string, m: typeof shield) =>
    `${name}: precision ${m.precision.toFixed(3)}, recall ${m.recall.toFixed(3)}, ${m.flagged} flagged`;
  t.diagnostic(report("Shield", shield));
  t.diagnostic(report("Hide", hide));
  assert.ok(shield.precision >= 0.86, report("Shield", shield));
  assert.ok(shield.recall >= 0.92, report("Shield", shield));
  assert.ok(hide.precision >= 0.9, report("Hide", hide));
  assert.ok(hide.recall >= 0.36, report("Hide", hide));
  // Reported speech about a death wish reads the same whether it's kind or not.
  const supportive = shield.falsePositives.filter((line) => line.label === "supportive");
  assert.deepEqual(
    supportive.map((line) => line.text),
    ["I'd never tell anyone to kill themselves", "nobody should tell you to kys"],
  );
});
