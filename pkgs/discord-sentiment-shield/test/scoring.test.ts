import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chat, vader } from "./lexicons.ts";

const reference = JSON.parse(
  readFileSync(new URL("fixtures/vader-reference.json", import.meta.url), "utf8"),
) as Record<string, number>;

test("matches the Python VADER reference on its own examples", () => {
  for (const [sentence, expected] of Object.entries(reference)) {
    assert.equal(vader.compound(sentence), expected, sentence);
  }
});

test("chat scorer agrees with VADER where the chat lexicon adds nothing", () => {
  for (const sentence of ["The book was good.", "VADER is not smart, handsome, nor funny.", "Not bad at all"]) {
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
    "don't you dare tell me to fuck off",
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
