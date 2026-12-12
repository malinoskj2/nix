import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { DEFAULT_SETTINGS, type Settings } from "../src/settings.ts";
import { AUTHOR_CLASS, BLUR_ATTR, NOTICE_CLASS, REPLY_ATTR, STATE_ATTR, Shield } from "../src/shield.ts";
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

function accessories(n: number): HTMLElement {
  return document.getElementById(`message-accessories-${mid(n)}`) as unknown as HTMLElement;
}

function click(el: Element): MouseEvent {
  const event = new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as MouseEvent;
  el.dispatchEvent(event);
  return event;
}

function press(el: Element, key: string): KeyboardEvent {
  const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
  el.dispatchEvent(event);
  return event;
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
  assert.ok(accessories(9).hasAttribute(BLUR_ATTR));
  assert.equal(nine.querySelector(`#message-username-${mid(9)}`)?.textContent, "Maple");
  assert.equal(nine.querySelector('[role="article"]')?.hasAttribute("aria-hidden"), false);
  assert.equal(nine.querySelector("button"), null, "there is no reveal button");
});

test("the blurred text is the reveal control, and the rest is hidden from assistive technology", () => {
  const text = content(9);
  assert.equal(text.getAttribute("role"), "button");
  assert.equal(text.getAttribute("tabindex"), "0");
  assert.equal(text.getAttribute("aria-label"), "Message hidden for its tone. Press Enter or click to show it.");
  assert.equal(text.hasAttribute("aria-hidden"), false);
  assert.equal(accessories(9).getAttribute("aria-hidden"), "true");
  assert.equal(accessories(9).hasAttribute("role"), false);
  assert.equal(accessories(9).hasAttribute("tabindex"), false);
});

test("a media-only message makes its blurred media the control", async () => {
  content(2).remove();
  accessories(2).innerHTML = '<div><img src="https://media.discordapp.net/attachments/1/2/photo.png" alt="photo.png"></div>';
  shield.setSettings({ ...SETTINGS, block: [MAPLE], blockStyle: "blur" });
  assert.equal(state(2), "shielded");
  assert.equal(accessories(2).getAttribute("role"), "button");
  assert.equal(accessories(2).getAttribute("tabindex"), "0");
  assert.equal(
    accessories(2).getAttribute("aria-label"),
    "Hidden message from a blocked user. Press Enter or click to show it.",
  );
  click(accessories(2).querySelector("img")!);
  assert.equal(state(2), "revealed");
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
  click(content(7));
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
  click(content(2));
  assert.equal(state(2), "revealed");
  assert.equal(content(2).hasAttribute(BLUR_ATTR), false);
  for (const attr of ["aria-hidden", "role", "tabindex", "aria-label", "title"]) {
    assert.equal(content(2).hasAttribute(attr), false, `${attr} goes with the blur`);
  }

  content(2).textContent = "honestly you're all braindead clowns, edited";
  await settle();
  shield.setSettings({ ...SETTINGS });
  assert.equal(state(2), "revealed");
});

test("the reveal click doesn't reach Discord, but later clicks do", () => {
  let reached = 0;
  row(9).querySelector('[role="article"]')!.addEventListener("click", () => reached++);
  const reveal = click(accessories(9).querySelector("article")!);
  assert.equal(state(9), "revealed");
  assert.equal(reveal.defaultPrevented, true);
  assert.equal(reached, 0, "the reveal click stops at the shield");
  const later = click(accessories(9).querySelector("article")!);
  assert.equal(later.defaultPrevented, false);
  assert.equal(reached, 1);
});

test("clicks outside the blurred content are left to Discord", () => {
  const event = click(row(9).querySelector(`#message-username-${mid(9)}`)!);
  assert.equal(event.defaultPrevented, false);
  assert.equal(state(9), "shielded");
});

test("Enter and Space on the focused control reveal it and keep focus on the message", () => {
  const article = row(8).querySelector<HTMLElement>('[role="article"]')!;
  content(8).focus();
  const enter = press(content(8), "Enter");
  assert.equal(enter.defaultPrevented, true);
  assert.equal(state(8), "revealed");
  assert.equal(document.activeElement, article);

  const space = press(content(9), " ");
  assert.equal(space.defaultPrevented, true);
  assert.equal(state(9), "revealed");

  const other = press(content(2), "a");
  assert.equal(other.defaultPrevented, false);
  assert.equal(state(2), "shielded");
  assert.equal(press(content(2), "Enter").defaultPrevented, true);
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
  assert.equal(content(3).hasAttribute("tabindex"), false);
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
  for (const el of next.querySelectorAll(`.${NOTICE_CLASS}`)) el.remove();
  assert.equal(next.querySelector(`[${STATE_ATTR}]`), null);
  list.replaceWith(next);
  await settle();
  assert.equal(state(2), "shielded");
  assert.equal(state(7), "blocked");
});

test("processing is idempotent and doesn't feed back into the observer", async () => {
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
