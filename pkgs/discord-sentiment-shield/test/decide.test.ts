import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decide.ts";
import { DEFAULT_SETTINGS, normalizeSettings, parseUserIds, toxicity, type Settings } from "../src/settings.ts";

const A = "111111111111111111";
const B = "222222222222222222";

function settings(overrides: Partial<Settings>): Settings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

test("users on no list are never acted on", () => {
  assert.deepEqual(decide(settings({}), A, -1), { action: "none" });
});

test("Block ignores sentiment and needs no text", () => {
  const s = settings({ block: [A] });
  assert.deepEqual(decide(s, A, 1), { action: "block", list: "block" });
  assert.deepEqual(decide(s, A, null), { action: "block", list: "block" });
  assert.deepEqual(decide(s, B, -1), { action: "none" });
});

test("Block can blur instead of showing the notice", () => {
  const s = settings({ block: [A], blockStyle: "blur", hide: [A], hideCutoff: 0 });
  assert.deepEqual(decide(s, A, 0.9), { action: "shield", list: "block" });
  assert.deepEqual(decide(s, A, -0.9), { action: "shield", list: "block" }, "Block's style wins over Hide");
  assert.deepEqual(decide(s, A, null), { action: "shield", list: "block" });
});

test("Hide blocks strictly below its cutoff", () => {
  const s = settings({ hide: [A], hideCutoff: -0.5 });
  assert.deepEqual(decide(s, A, -0.51), { action: "block", list: "hide" });
  assert.deepEqual(decide(s, A, -0.5), { action: "none" });
  assert.deepEqual(decide(s, A, 0.9), { action: "none" });
});

test("Shield blurs strictly below its cutoff", () => {
  const s = settings({ shield: [A], shieldCutoff: -0.2 });
  assert.deepEqual(decide(s, A, -0.3), { action: "shield", list: "shield" });
  assert.deepEqual(decide(s, A, -0.2), { action: "none" });
});

test("Hide wins over Shield below the hide cutoff, Shield applies between", () => {
  const s = settings({ hide: [A], shield: [A], hideCutoff: -0.6, shieldCutoff: -0.3 });
  assert.equal(decide(s, A, -0.8).action, "block");
  assert.equal(decide(s, A, -0.4).action, "shield");
  assert.equal(decide(s, A, -0.1).action, "none");
});

test("Block wins over Hide and Shield", () => {
  const s = settings({ block: [A], hide: [A], shield: [A] });
  assert.deepEqual(decide(s, A, 0.5), { action: "block", list: "block" });
});

test("unknown author or unreadable text leaves the message alone", () => {
  const s = settings({ hide: [A], shield: [A] });
  assert.deepEqual(decide(s, null, -1), { action: "none" });
  assert.deepEqual(decide(s, A, null), { action: "none" });
});

test("stored settings are validated", () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  const s = normalizeSettings({ block: [A, A, "nope", 5], hide: "x", hideCutoff: -7, shieldCutoff: "0" });
  assert.deepEqual(s.block, [A]);
  assert.deepEqual(s.hide, []);
  assert.equal(s.hideCutoff, -1);
  assert.equal(s.shieldCutoff, DEFAULT_SETTINGS.shieldCutoff);
  assert.equal(s.blockStyle, "notice");
  assert.equal(normalizeSettings({ blockStyle: "blur" }).blockStyle, "blur");
  assert.equal(normalizeSettings({ blockStyle: "loud" }).blockStyle, "notice");
});

test("ID input accepts lists and mentions and reports the rest", () => {
  assert.deepEqual(parseUserIds(`${A}, <@${B}>\n<@!${A}> 12 bob`), { ids: [A, B, A], invalid: ["12", "bob"] });
});

test("toxicity is the negated score, so a higher cutoff on the page is more hostile", () => {
  assert.equal(toxicity(DEFAULT_SETTINGS.hideCutoff), 0.6);
  assert.equal(toxicity(DEFAULT_SETTINGS.shieldCutoff), 0.3);
  assert.equal(Object.is(toxicity(0), 0), true, "no −0.00 on the page");
  for (const value of [-1, -0.35, 0.5, 1]) assert.equal(toxicity(toxicity(value)), value);
  // Shown cutoff 0.3 stores −0.3: toxicity 0.4 (score −0.4) is acted on, toxicity 0.2 is not.
  const s = settings({ shield: [A], shieldCutoff: toxicity(0.3) });
  assert.equal(decide(s, A, toxicity(0.4)).action, "shield");
  assert.equal(decide(s, A, toxicity(0.2)).action, "none");
});
