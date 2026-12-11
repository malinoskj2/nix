import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { DEFAULT_SETTINGS, type Settings } from "../src/settings.ts";
import { messageParts } from "../src/discord-dom.ts";
import {
  ANCHOR_ATTR,
  AUTHOR_CLASS,
  BLUR_ATTR,
  NOTICE_CLASS,
  placeReveal,
  REPLY_ATTR,
  REVEAL_CLASS,
  STATE_ATTR,
  Shield,
} from "../src/shield.ts";
import { chat } from "./lexicons.ts";

const fixture = readFileSync(new URL("fixtures/discord-channel.html", import.meta.url), "utf8");

const CH = "900000000000000001";
const MAPLE = "310000000000000001";
const ROOK = "320000000000000002";
const SABLE = "330000000000000003";
const QUILL = "350000000000000005";
const mid = (n: number) => `1000000000000000${String(n).padStart(2, "0")}`;

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  block: [QUILL],
  hide: [ROOK],
  shield: [MAPLE, SABLE],
};

let window: Window;
let document: Document;
let shield: Shield;

function row(n: number): HTMLElement {
  return document.getElementById(`chat-messages-${CH}-${mid(n)}`) as unknown as HTMLElement;
}

function state(n: number): string | null {
  return row(n).getAttribute(STATE_ATTR);
}

function content(n: number): HTMLElement {
  return document.getElementById(`message-content-${mid(n)}`) as unknown as HTMLElement;
}

// Sable has Discord's default avatar, whose URL carries no user ID; Discord's React props do.
function attachSableFiber(): void {
  const article = row(8).querySelector('[role="article"]') as unknown as Record<string, unknown>;
  article["__reactFiber$test"] = {
    memoizedProps: { className: "x" },
    return: { memoizedProps: { message: { id: mid(8), author: { id: SABLE } } }, return: null },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => window.setTimeout(resolve, 0));
}

async function frame(): Promise<void> {
  await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
}

function followUp(n: number, text: string): string {
  const id = mid(n);
  return `<li id="chat-messages-${CH}-${id}" class="messageListItem_d5deea"><div class="message_d5deea cozyMessage_d5deea" role="article"><div class="contents_c19a55"><span class="timestamp_c19a55"><time>21:30</time></span><div id="message-content-${id}" class="markup_f8f345 messageContent_c19a55">${text}</div></div><div id="message-accessories-${id}"></div></div></li>`;
}

beforeEach(() => {
  window = new Window({ url: "https://discord.com/channels/800000000000000001/900000000000000001" });
  document = window.document as unknown as Document;
  document.write(fixture);
  attachSableFiber();
  shield = new Shield(document, (text) => chat.score(text), SETTINGS);
  shield.start();
});

afterEach(async () => {
  shield.stop();
  await window.happyDOM.close();
});

test("grouped follow-ups inherit the group start's author", () => {
  assert.equal(state(1), null, "friendly group start is untouched");
  assert.equal(state(2), "shielded", "hostile follow-up from Maple is shielded");
  assert.equal(state(3), null, "neutral follow-up is untouched");
  assert.equal(state(5), "blocked", "hostile follow-up from Rook (guild avatar) is hidden");
  assert.equal(state(4), null);
});

test("shielded messages blur text and embeds but keep the author visible", () => {
  const nine = row(9);
  assert.equal(state(9), "shielded");
  assert.ok(content(9).hasAttribute(BLUR_ATTR));
  assert.equal(content(9).getAttribute("aria-hidden"), "true");
  const accessories = document.getElementById(`message-accessories-${mid(9)}`)!;
  assert.ok(accessories.hasAttribute(BLUR_ATTR));
  assert.equal(nine.querySelector(`#message-username-${mid(9)}`)?.textContent, "Maple");
  assert.equal(nine.querySelector('[role="article"]')?.hasAttribute("aria-hidden"), false);
  const button = nine.querySelector(`.${REVEAL_CLASS}`) as HTMLButtonElement | null;
  assert.ok(button);
  assert.equal(button.tagName, "BUTTON");
});

test("hidden and blocked messages show only a neutral notice", () => {
  for (const n of [5, 7]) {
    const notice = row(n).querySelector(`.${NOTICE_CLASS}`);
    assert.equal(notice?.textContent, "A message was blocked");
    assert.equal(notice?.querySelector("img, button"), null);
    assert.equal(row(n).querySelector('[role="article"]')?.getAttribute("aria-hidden"), "true");
  }
  assert.equal(state(7), "blocked", "Block applies to a friendly message");
});

test("Block's blur style blurs in place, can be revealed, and switches live", () => {
  shield.setSettings({ ...SETTINGS, blockStyle: "blur" });
  assert.equal(state(7), "shielded");
  assert.equal(row(7).querySelector(`.${NOTICE_CLASS}`), null);
  assert.ok(content(7).hasAttribute(BLUR_ATTR));
  assert.equal(row(7).querySelector(`#message-username-${mid(7)}`)?.textContent, "Quill");
  const button = row(7).querySelector(`.${REVEAL_CLASS}`) as HTMLElement;
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  assert.equal(state(7), "revealed");

  shield.setSettings({ ...SETTINGS, blockStyle: "notice" });
  assert.equal(state(7), "blocked", "a reveal never lifts the notice style");
  assert.equal(content(7).hasAttribute(BLUR_ATTR), false);
  assert.ok(row(7).querySelector(`.${NOTICE_CLASS}`));
});

test("authors with default avatars resolve through React props", () => {
  assert.equal(state(8), "shielded");
});

test("a message is left alone when its author can't be determined", async () => {
  shield.stop();
  const fresh = new Window({ url: "https://discord.com/channels/1/2" });
  const doc = fresh.document as unknown as Document;
  doc.write(fixture);
  const other = new Shield(doc, (text) => chat.score(text), SETTINGS);
  other.start();
  assert.equal(doc.getElementById(`chat-messages-${CH}-${mid(8)}`)!.getAttribute(STATE_ATTR), null);
  other.stop();
  await fresh.happyDOM.close();
});

test("replies to a hidden message hide the quoted preview", () => {
  const reply = document.getElementById(`message-reply-context-${mid(6)}`)!;
  assert.equal(reply.getAttribute(REPLY_ATTR), "block");
  assert.equal(state(6), null, "the reply itself is untouched");
});

test("revealing a shielded message unblurs it and it stays revealed", async () => {
  const button = row(2).querySelector(`.${REVEAL_CLASS}`) as HTMLElement;
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  assert.equal(state(2), "revealed");
  assert.equal(content(2).hasAttribute(BLUR_ATTR), false);
  assert.equal(content(2).hasAttribute("aria-hidden"), false);
  assert.equal(row(2).querySelector(`.${REVEAL_CLASS}`), null);

  content(2).textContent = "honestly you're all braindead clowns, edited";
  await settle();
  shield.setSettings({ ...SETTINGS });
  assert.equal(state(2), "revealed");
});

test("clicking the blurred text reveals it", () => {
  content(8).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  assert.equal(state(8), "revealed");
});

test("live messages are processed as they arrive, including follow-ups", async () => {
  const list = document.querySelector('ol[data-list-id="chat-messages"]')!;
  list.insertAdjacentHTML("beforeend", followUp(11, "useless garbage, I hate this"));
  await settle();
  // Wren started the last group, and Wren is on no list.
  assert.equal(state(11), null);

  list.insertAdjacentHTML(
    "beforeend",
    `<li id="chat-messages-${CH}-${mid(12)}"><div role="article"><div class="contents_c19a55"><img class="avatar_c19a55" src="https://cdn.discordapp.com/avatars/${MAPLE}/abc.webp"><h3><span id="message-username-${mid(12)}">Maple</span></h3><div id="message-content-${mid(12)}">ok</div></div></div></li>` +
      followUp(13, "you're all pathetic losers"),
  );
  await settle();
  assert.equal(state(12), null);
  assert.equal(state(13), "shielded");
});

test("edits are rescored", async () => {
  content(3).textContent = "you're all useless idiots";
  await settle();
  assert.equal(state(3), "shielded");
  content(3).textContent = "never mind, see you tonight";
  await settle();
  assert.equal(state(3), null);
  assert.equal(row(3).querySelector(`.${REVEAL_CLASS}`), null);
});

test("settings apply live", () => {
  shield.setSettings({ ...SETTINGS, hide: [], block: [] });
  assert.equal(state(5), null);
  assert.equal(state(7), null);
  assert.equal(row(5).querySelector(`.${NOTICE_CLASS}`), null);
  assert.equal(document.getElementById(`message-reply-context-${mid(6)}`)!.hasAttribute(REPLY_ATTR), false);

  shield.setSettings({ ...SETTINGS, shield: [MAPLE, ROOK], hide: [ROOK], hideCutoff: -0.99, shieldCutoff: -0.5 });
  assert.equal(state(5), "shielded", "below shield, above hide: Shield applies");
  shield.setSettings({ ...SETTINGS, shield: [ROOK], hide: [ROOK], hideCutoff: -0.6 });
  assert.equal(state(5), "blocked", "below both cutoffs: Hide wins");
  shield.setSettings({ ...SETTINGS, block: [ROOK], hide: [ROOK], shield: [ROOK] });
  assert.equal(state(4), "blocked", "Block wins, even for a friendly message");
});

test("a channel switch processes the new list", async () => {
  const list = document.querySelector('ol[data-list-id="chat-messages"]')!;
  const next = list.cloneNode(true) as Element;
  for (const el of next.querySelectorAll(`[${STATE_ATTR}], [${BLUR_ATTR}], [${REPLY_ATTR}], [aria-hidden]`)) {
    for (const attr of [STATE_ATTR, BLUR_ATTR, REPLY_ATTR]) el.removeAttribute(attr);
  }
  for (const el of next.querySelectorAll(`.${NOTICE_CLASS}, .${REVEAL_CLASS}`)) el.remove();
  assert.equal(next.querySelector(`[${STATE_ATTR}]`), null);
  list.replaceWith(next);
  await settle();
  assert.equal(state(2), "shielded");
  assert.equal(state(7), "blocked");
});

test("processing is idempotent and doesn't feed back into the observer", async () => {
  await frame();
  const before = document.body.innerHTML;
  shield.processAll();
  await settle();
  await settle();
  assert.equal(document.body.innerHTML, before);
  assert.equal(document.querySelectorAll(`.${NOTICE_CLASS}`).length, 2);
});

function authorLabel(n: number): HTMLElement | null {
  return row(n).querySelector(`.${AUTHOR_CLASS}`);
}

test("a shown follow-up under a blocked group start is labelled with its author", async () => {
  row(7).insertAdjacentHTML("afterend", followUp(14, "anyway, good game"));
  row(14).insertAdjacentHTML("afterend", followUp(15, "see you all tomorrow"));
  shield.setSettings({ ...SETTINGS, block: [], hide: [QUILL], shield: [QUILL] });
  content(7).textContent = "you're all pathetic losers, uninstall";
  await settle();
  assert.equal(state(7), "blocked", "Hide replaced the group start and its header");
  assert.equal(state(14), null);
  const label = authorLabel(14);
  assert.equal(label?.textContent, "Quill");
  assert.equal(label?.nextElementSibling, content(14), "the label sits where the header's name was");
  assert.equal(authorLabel(15), null, "only the first shown follow-up needs it");
  assert.equal(authorLabel(7), null);

  content(14).textContent = "honestly you're all braindead clowns";
  await settle();
  assert.equal(state(14), "shielded");
  assert.equal(authorLabel(14)?.textContent, "Quill", "a shielded follow-up keeps its label");
  assert.equal(authorLabel(14)?.hasAttribute(BLUR_ATTR), false, "the name isn't blurred");

  content(14).textContent = "you're a pathetic loser, uninstall";
  await settle();
  assert.equal(state(14), "blocked");
  assert.equal(authorLabel(14), null);
  assert.equal(authorLabel(15)?.textContent, "Quill", "the label moves past a blocked follow-up");

  content(7).textContent = "gg everyone";
  content(14).textContent = "anyway, good game";
  await settle();
  assert.equal(state(7), null);
  assert.equal(authorLabel(14), null, "the label goes once the header is back");
  assert.equal(authorLabel(15), null);
  assert.equal(document.querySelectorAll(`.${AUTHOR_CLASS}`).length, 0);
});

test("a follow-up under a Block-listed author's notice is labelled too, idempotently", async () => {
  row(7).insertAdjacentHTML("afterend", followUp(14, "anyway, good game"));
  await settle();
  assert.equal(state(7), "blocked");
  assert.equal(state(14), "blocked", "Block covers the whole group");
  shield.setSettings({ ...SETTINGS, block: [], hide: [QUILL] });
  content(7).textContent = "shut up, nobody asked, loser";
  await settle();
  assert.equal(authorLabel(14)?.textContent, "Quill");
  const before = document.body.innerHTML;
  shield.processAll();
  assert.equal(document.body.innerHTML, before, "relabelling is idempotent");
});

function stubBox(el: Element, left: number, top: number, width: number, height: number): void {
  (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
}

function reveal(n: number): HTMLElement {
  return row(n).querySelector(`.${REVEAL_CLASS}`) as HTMLElement;
}

test("the reveal anchors to media when there is any, otherwise to the text", () => {
  assert.equal(reveal(9).getAttribute(ANCHOR_ATTR), "media", "an embed counts as media");
  assert.equal(reveal(2).getAttribute(ANCHOR_ATTR), "text");
  assert.equal(reveal(8).getAttribute(ANCHOR_ATTR), "text");
});

test("reaction and emoji images don't count as media", async () => {
  const accessories = document.getElementById(`message-accessories-${mid(2)}`)!;
  accessories.insertAdjacentHTML(
    "beforeend",
    `<div id="message-reactions-${mid(2)}"><div role="button"><img alt="😂" src="https://discord.com/assets/x.svg"></div></div><img class="emoji" alt="🔥" src="https://discord.com/assets/y.svg">`,
  );
  await settle();
  assert.equal(reveal(2).getAttribute(ANCHOR_ATTR), "text");
  accessories.insertAdjacentHTML("beforeend", `<div><img alt="photo.png" src="https://media.discordapp.net/attachments/1/2/photo.png"></div>`);
  await settle();
  assert.equal(reveal(2).getAttribute(ANCHOR_ATTR), "media");
});

test("media reveals sit at the centre of the media's box, across every attachment", () => {
  const parts = messageParts(row(2))!;
  parts.accessories!.innerHTML = '<div><img src="a.png"></div><div><video src="b.mp4"></video></div>';
  const [image, video] = [...parts.accessories!.querySelectorAll("img, video")];
  stubBox(parts.row, 0, 1000, 800, 400);
  stubBox(image!, 72, 1030, 300, 200);
  stubBox(video!, 72, 1234, 400, 150);
  assert.deepEqual(placeReveal(parts), { left: 72 + 200, top: 30 + (384 - 30) / 2 });
});

test("media too small to have loaded falls back to the text's first line", () => {
  const parts = messageParts(row(2))!;
  parts.accessories!.innerHTML = '<div><img src="a.png"></div>';
  stubBox(parts.row, 0, 1000, 800, 120);
  stubBox(parts.accessories!.querySelector("img")!, 72, 1060, 0, 0);
  stubBox(parts.content!, 72, 1020, 680, 66);
  parts.content!.style.lineHeight = "22px";
  assert.deepEqual(placeReveal(parts), { left: 72, top: 20 + 11 });
});

test("the reveal is placed on the next frame and follows its row's size", async () => {
  const parts = messageParts(row(2))!;
  stubBox(parts.row, 0, 500, 800, 30);
  stubBox(parts.content!, 72, 504, 680, 22);
  parts.content!.style.lineHeight = "22px";
  shield.processAll();
  await frame();
  assert.equal(reveal(2).style.left, "72px");
  assert.equal(reveal(2).style.top, "15px");
});
