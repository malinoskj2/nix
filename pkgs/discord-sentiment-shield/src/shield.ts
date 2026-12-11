import { decide, type Verdict } from "./decide.ts";
import {
  authorName,
  isOwn,
  messageParts,
  messageRows,
  messageText,
  replyParts,
  resolveAuthorId,
  type AuthorName,
  type MessageParts,
} from "./discord-dom.ts";
import type { Settings } from "./settings.ts";

export const STATE_ATTR = "data-dss-state";
export const BLUR_ATTR = "data-dss-blur";
export const REPLY_ATTR = "data-dss-reply";
export const NOTICE_CLASS = "dss-notice";
export const REVEAL_CLASS = "dss-reveal";
export const ANCHOR_ATTR = "data-dss-anchor";
export const AUTHOR_CLASS = "dss-author";

const CACHE_LIMIT = 5000;

type Scorer = (text: string) => number;

export class Shield {
  private settings: Settings;
  private readonly doc: Document;
  private readonly scorer: Scorer;
  private readonly scores = new Map<string, number>();
  private readonly verdicts = new Map<string, Verdict>();
  private readonly revealed = new Set<string>();
  private observer: MutationObserver | null = null;
  private resizer: ResizeObserver | null = null;
  private readonly unplaced = new Set<HTMLElement>();
  private frame: number | null = null;

  constructor(doc: Document, scorer: Scorer, settings: Settings) {
    this.doc = doc;
    this.scorer = scorer;
    this.settings = settings;
  }

  start(): void {
    const view = this.doc.defaultView;
    if (view === null || this.observer !== null) return;
    this.observer = new view.MutationObserver((records) => this.onMutations(records));
    this.observer.observe(this.doc.body, { childList: true, subtree: true, characterData: true });
    // A shielded row's media loads and the window resizes after the button is placed.
    if (typeof view.ResizeObserver === "function") {
      this.resizer = new view.ResizeObserver((entries) => {
        for (const entry of entries) this.schedulePlace(entry.target as HTMLElement);
      });
    }
    this.doc.addEventListener("click", this.onClick, true);
    this.processAll();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.resizer?.disconnect();
    this.resizer = null;
    if (this.frame !== null) this.doc.defaultView?.cancelAnimationFrame(this.frame);
    this.frame = null;
    this.unplaced.clear();
    this.doc.removeEventListener("click", this.onClick, true);
  }

  setSettings(settings: Settings): void {
    this.settings = settings;
    this.processAll();
  }

  processAll(): void {
    this.processRows(messageRows(this.doc));
  }

  score(text: string): number {
    let score = this.scores.get(text);
    if (score === undefined) {
      if (this.scores.size >= CACHE_LIMIT) this.scores.clear();
      score = this.scorer(text);
      this.scores.set(text, score);
    }
    return score;
  }

  reveal(messageId: string): void {
    this.revealed.add(messageId);
    this.processAll();
  }

  private onMutations(records: MutationRecord[]): void {
    const lists = new Set<Element>();
    for (const record of records) {
      if (isOwnMutation(record)) continue;
      const target = record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement;
      const row = target?.closest('li[id^="chat-messages-"]');
      if (row?.parentElement) {
        lists.add(row.parentElement);
        continue;
      }
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        if (el.matches('li[id^="chat-messages-"]') && el.parentElement) lists.add(el.parentElement);
        else if (el.querySelector('li[id^="chat-messages-"]')) lists.add(el);
      }
    }
    for (const list of lists) this.processRows(messageRows(list));
  }

  // Message rows are processed in document order so a follow-up message sees the verdict of
  // the replies and group start above it. When a notice replaces a group start, its header goes
  // with it, so the group's first shown follow-up gets the author's name instead.
  private processRows(rows: readonly HTMLElement[]): void {
    let headless: AuthorName | null = null;
    for (const row of rows) {
      const parts = messageParts(row);
      if (parts === null) continue;
      const verdict = this.verdictFor(parts);
      if (this.verdicts.size >= CACHE_LIMIT) this.verdicts.clear();
      this.verdicts.set(parts.id, verdict);
      this.apply(parts, verdict);
      this.applyReply(parts);
      if (parts.groupStart) headless = null;
      const blocked = verdict.action === "block";
      this.applyAuthor(parts, blocked ? null : headless);
      if (parts.groupStart && blocked) headless = authorName(parts);
      else if (!blocked) headless = null;
    }
  }

  private applyAuthor(parts: MessageParts, author: AuthorName | null): void {
    const existing = parts.row.querySelector<HTMLElement>(`.${AUTHOR_CLASS}`);
    const anchor = parts.content ?? parts.accessories;
    if (author === null || anchor === null) {
      existing?.remove();
      return;
    }
    if (existing?.textContent === author.name && existing.nextElementSibling === anchor) {
      if (existing.style.color !== author.color) existing.style.color = author.color;
      return;
    }
    existing?.remove();
    const label = this.doc.createElement("div");
    label.className = AUTHOR_CLASS;
    label.textContent = author.name;
    label.style.color = author.color;
    anchor.before(label);
  }

  private verdictFor(parts: MessageParts): Verdict {
    const authorId = resolveAuthorId(parts);
    const text = messageText(parts.content);
    const verdict = decide(this.settings, authorId, text === null ? null : this.score(text));
    if (verdict.action === "shield" && this.revealed.has(parts.id)) return { action: "none" };
    return verdict;
  }

  private apply(parts: MessageParts, verdict: Verdict): void {
    const { row } = parts;
    const state = verdict.action === "block" ? "blocked" : verdict.action === "shield" ? "shielded" : null;
    setAttr(row, STATE_ATTR, state ?? (this.revealed.has(parts.id) ? "revealed" : null));

    const blurred = verdict.action === "shield";
    for (const el of [parts.content, parts.accessories]) {
      if (el === null) continue;
      setAttr(el, BLUR_ATTR, blurred ? "" : null);
      setAttr(el, "aria-hidden", blurred || verdict.action === "block" ? "true" : null);
    }
    setAttr(parts.article, "aria-hidden", verdict.action === "block" ? "true" : null);

    this.ensureChild(row, NOTICE_CLASS, verdict.action === "block", () => {
      const notice = this.doc.createElement("div");
      notice.className = NOTICE_CLASS;
      notice.setAttribute("role", "note");
      notice.textContent = "A message was blocked";
      return notice;
    });
    const button = this.ensureChild(row, REVEAL_CLASS, blurred, () => {
      const created = this.doc.createElement("button");
      created.type = "button";
      created.className = REVEAL_CLASS;
      created.textContent = "Show message";
      return created;
    });
    if (button === null) {
      this.resizer?.unobserve(row);
    } else {
      setAttr(button, ANCHOR_ATTR, hasMedia(parts.accessories) ? "media" : "text");
      this.resizer?.observe(row);
      this.schedulePlace(row);
    }
    setAttr(
      button,
      "title",
      verdict.action === "shield" && verdict.list === "block"
        ? "This message is from a blocked user. Show it."
        : "This message was shielded for its tone. Show it.",
    );
  }

  private applyReply(parts: MessageParts): void {
    if (parts.replyContext === null) return;
    const reply = replyParts(parts.replyContext);
    let verdict = reply.messageId === null ? undefined : this.verdicts.get(reply.messageId);
    if (verdict === undefined) {
      const text = messageText(reply.preview);
      verdict = decide(this.settings, reply.authorId, text === null ? null : this.score(text));
    }
    if (verdict.action === "shield" && reply.messageId !== null && this.revealed.has(reply.messageId)) {
      verdict = { action: "none" };
    }
    const mode = verdict.action === "none" ? null : verdict.action;
    setAttr(parts.replyContext, REPLY_ATTR, mode);
    if (reply.preview !== null) setAttr(reply.preview, "aria-hidden", mode === null ? null : "true");
  }

  private ensureChild(
    row: HTMLElement,
    className: string,
    wanted: boolean,
    create: () => HTMLElement,
  ): Element | null {
    const existing = [...row.children].find((child) => child.classList.contains(className));
    if (!wanted) {
      existing?.remove();
      return null;
    }
    if (existing !== undefined) return existing;
    const created = create();
    row.append(created);
    return created;
  }

  private schedulePlace(row: HTMLElement): void {
    this.unplaced.add(row);
    const view = this.doc.defaultView;
    if (this.frame !== null || view === null) return;
    this.frame = view.requestAnimationFrame(() => {
      this.frame = null;
      this.placeAll();
    });
  }

  // Every box is measured before any button moves, so placing many rows lays out once.
  placeAll(): void {
    const moves: [Element, Placement][] = [];
    for (const row of this.unplaced) {
      const parts = row.isConnected ? messageParts(row) : null;
      const button = [...row.children].find((child) => child.classList.contains(REVEAL_CLASS));
      if (parts === null || button === undefined) {
        this.resizer?.unobserve(row);
        continue;
      }
      const placement = placeReveal(parts);
      if (placement !== null) moves.push([button, placement]);
    }
    this.unplaced.clear();
    for (const [button, { left, top }] of moves) {
      const style = (button as HTMLElement).style;
      if (style.left !== `${left}px`) style.left = `${left}px`;
      if (style.top !== `${top}px`) style.top = `${top}px`;
    }
  }

  private readonly onClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const row = target?.closest?.(`li[${STATE_ATTR}="shielded"]`);
    if (!row) return;
    if (!target?.closest(`.${REVEAL_CLASS}, [${BLUR_ATTR}]`)) return;
    event.preventDefault();
    event.stopPropagation();
    const id = messageParts(row as HTMLElement)?.id;
    if (id !== undefined) this.reveal(id);
  };
}

const MEDIA = "img, video, canvas, article";
const MIN_MEDIA_SIZE = 48;

function mediaElements(accessories: Element | null): Element[] {
  if (accessories === null) return [];
  return [...accessories.querySelectorAll(MEDIA)].filter(
    (el) => !el.matches(".emoji") && el.closest('[id^="message-reactions-"]') === null,
  );
}

export function hasMedia(accessories: Element | null): boolean {
  return mediaElements(accessories).length > 0;
}

export interface Placement {
  left: number;
  top: number;
}

// Where the reveal button goes, relative to its row: the centre of the message's media, as
// Discord places a spoiler's warning, or else the start of the text's first line.
export function placeReveal(parts: MessageParts): Placement | null {
  const origin = parts.row.getBoundingClientRect();
  const boxes = mediaElements(parts.accessories)
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.width >= MIN_MEDIA_SIZE && r.height >= MIN_MEDIA_SIZE);
  if (boxes.length > 0) {
    const left = Math.min(...boxes.map((r) => r.left));
    const right = Math.max(...boxes.map((r) => r.right));
    const top = Math.min(...boxes.map((r) => r.top));
    const bottom = Math.max(...boxes.map((r) => r.bottom));
    return { left: (left + right) / 2 - origin.left, top: (top + bottom) / 2 - origin.top };
  }
  const text = parts.content ?? parts.accessories;
  if (text === null) return null;
  const box = text.getBoundingClientRect();
  const view = text.ownerDocument.defaultView;
  const lineHeight = Number.parseFloat(view?.getComputedStyle(text).lineHeight ?? "");
  const line = Number.isFinite(lineHeight) && lineHeight > 0 ? Math.min(lineHeight, box.height) : box.height;
  return { left: box.left - origin.left, top: box.top + line / 2 - origin.top };
}

function setAttr(el: Element | null, name: string, value: string | null): void {
  if (el === null) return;
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

function isOwnMutation(record: MutationRecord): boolean {
  if (record.type !== "childList") return false;
  const nodes = [...record.addedNodes, ...record.removedNodes];
  return nodes.length > 0 && nodes.every((node) => node.nodeType === 1 && isOwn(node as Element));
}
